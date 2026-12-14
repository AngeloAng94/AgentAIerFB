import { v } from "convex/values";
import { action, query, mutation, internalQuery, internalMutation } from "./_generated/server";
import { internal } from "./_generated/api";
import { getAuthUserId } from "@convex-dev/auth/server";
import { requireUserId } from "./authz";
import { credentialStatus, LLMError, type SettingsLike } from "./llmConfig";
import { normalizeAndValidateApiKey, normalizeApiKey } from "../lib/agent/normalizeApiKey";
import { SECRET_LLM_API_KEY, SECRET_NOTIFICATION_WEBHOOK } from "./secretNames";
import {
  decryptSecret,
  encryptSecret,
  encryptionKeyConfigured,
  type VaultRow,
} from "./secretVault";

/**
 * AI settings (Settings → AI Configuration).
 *
 * The settings row holds NON-SECRET configuration only: provider, base URL,
 * model, mode and the last connection test. The provider credential is
 * encrypted at rest in the `secrets` table (see secretVault.ts) and exists in
 * memory only while a call needs it, so:
 *
 *   • no query can return it (`get` reports `hasApiKey` only);
 *   • no write can store it in the clear (`save` encrypts before writing);
 *   • decryption is scoped to the authenticated owner.
 */

export interface SaveSecretResult {
  hasApiKey: boolean;
  stored: boolean;
  /** A legacy plaintext credential was moved into the encrypted vault. */
  migrated: boolean;
}

export interface ConnectionTestResult {
  ok: boolean;
  code?: string;
  message: string;
  model: string;
  latencyMs: number;
  effective: string;
}

/**
 * Format check for the notification target: http(s) only, no embedded
 * credentials. The destination is classified and pinned by the SSRF guard at
 * delivery time, on every single delivery.
 */
function parseWebhookUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("URL_INVALID:The webhook URL is not a valid URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("URL_SCHEME_BLOCKED:Only http and https webhook URLs are supported.");
  }
  if (url.username || url.password) {
    throw new Error("URL_CREDENTIALS_BLOCKED:Webhook URLs with embedded credentials are refused.");
  }
  return url;
}

/** Raw settings row for a verified owner (no credential field exists). */
export const readForOwner = internalQuery({
  args: { userId: v.string() },
  handler: async (ctx, args) => {
    return (
      (await ctx.db
        .query("settings")
        .withIndex("by_user", (q) => q.eq("userId", args.userId))
        .first()) ?? null
    );
  },
});

/**
 * Internal raw settings of the authenticated user. Internal-only: consumed
 * server-side via internal.settings.getRaw — never exposed to the client.
 */
export const getRaw = internalQuery({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const row = await ctx.db
      .query("settings")
      .withIndex("by_user", (q) => q.eq("userId", String(userId)))
      .first();
    return row ?? null;
  },
});

/** Public view of settings: never includes (and never had) the credential. */
export const get = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const owner = String(userId);
    const row = await ctx.db
      .query("settings")
      .withIndex("by_user", (q) => q.eq("userId", owner))
      .first();
    // Only the PRESENCE of a stored secret is inspected here: the ciphertext is
    // never decrypted in a query.
    const stored = await ctx.db
      .query("secrets")
      .withIndex("by_user", (q) => q.eq("userId", owner))
      .collect();
    const credentials = credentialStatus(
      row as SettingsLike | null,
      stored.some((secret) => secret.name === SECRET_LLM_API_KEY),
    );
    const hasApprovalWebhook = stored.some(
      (secret) => secret.name === SECRET_NOTIFICATION_WEBHOOK,
    );

    if (!row) {
      return {
        llmProvider: "openai",
        llmBaseUrl: "",
        llmModel: "",
        llmMode: "demo" as const,
        hasApiKey: credentials.hasCredential,
        hasApprovalWebhook,
        // Whether the secret vault can work at all (AGENTAIER_ENCRYPTION_KEY).
        // Exposed so the Settings screen can explain why saving is impossible
        // instead of failing only after the user typed a key.
        secretStorageConfigured: encryptionKeyConfigured(),
        lastConnectionTest: undefined as
          | { at: number; ok: boolean; error?: string; model?: string }
          | undefined,
      };
    }
    return {
      llmProvider: row.llmProvider || "openai",
      llmBaseUrl: row.llmBaseUrl || "",
      llmModel: row.llmModel || "",
      llmMode: row.llmMode || "demo",
      hasApiKey: credentials.hasCredential,
      hasApprovalWebhook,
      secretStorageConfigured: encryptionKeyConfigured(),
      lastConnectionTest: row.lastConnectionTest,
    };
  },
});

/**
 * Save the AI configuration. An empty/absent key KEEPS the stored one; a new key
 * is encrypted BEFORE anything is written, so a missing vault key can never
 * leave a half-saved (or plaintext) configuration behind.
 */
export const save = mutation({
  args: {
    llmProvider: v.union(v.literal("openai"), v.literal("openai-compatible")),
    llmBaseUrl: v.optional(v.string()),
    llmModel: v.optional(v.string()),
    llmApiKey: v.optional(v.string()), // empty/undefined keeps the stored key
    llmMode: v.union(v.literal("demo"), v.literal("live")),
  },
  handler: async (ctx, args): Promise<SaveSecretResult> => {
    // Authorization: owner derived from the session (never the payload).
    const userId = await requireUserId(ctx);
    const owner = String(userId);

    // Copy/paste formatting (line breaks, tabs, zero-width characters) is
    // stripped before the credential is encrypted. A value that still cannot be
    // sent as an HTTP header is REFUSED here with an explicit, value-free code —
    // it is never stored as an unusable secret.
    const raw = args.llmApiKey ?? "";
    const candidate = raw.trim() === "" ? null : normalizeAndValidateApiKey(raw);
    if (candidate && !candidate.ok) {
      throw new LLMError(candidate.code as string, candidate.message as string);
    }
    const provided = candidate?.ok ? candidate.key : "";
    const cipher = provided ? await encryptSecret(provided) : null;

    const existing = await ctx.db
      .query("settings")
      .withIndex("by_user", (q) => q.eq("userId", owner))
      .first();

    const patch = {
      llmProvider: args.llmProvider as string,
      llmBaseUrl: args.llmBaseUrl || undefined,
      llmModel: args.llmModel || undefined,
      llmMode: args.llmMode,
    };
    if (existing) await ctx.db.patch(existing._id, patch);
    else await ctx.db.insert("settings", { userId: owner, ...patch });

    const writeSecret = async (valueCipher: string) => {
      await ctx.runMutation(internal.secretStore.putForOwner, {
        userId: owner,
        name: SECRET_LLM_API_KEY,
        valueCipher,
      });
    };

    // A legacy plaintext credential (pre-vault data) is migrated and then
    // REMOVED from the row, so the database converges to "ciphertext only".
    const fresh = await ctx.db
      .query("settings")
      .withIndex("by_user", (q) => q.eq("userId", owner))
      .first();
    const legacyRaw = (fresh as unknown as { llmApiKey?: unknown } | null)?.llmApiKey;
    // A legacy plaintext credential is normalized on the way INTO the vault too:
    // it must not keep the formatting that made it unusable at the header.
    const legacy = typeof legacyRaw === "string" ? normalizeApiKey(legacyRaw) : "";
    if (legacy && fresh) {
      const record = fresh as unknown as Record<string, unknown>;
      const { _id: _id, _creationTime: _creationTime, llmApiKey: _legacy, ...rest } = record;
      void _id;
      void _creationTime;
      void _legacy;
      await ctx.db.replace(fresh._id, rest as never);
    }

    if (cipher) {
      await writeSecret(cipher);
      return { hasApiKey: true, stored: true, migrated: legacy !== "" };
    }
    if (legacy) {
      await writeSecret(await encryptSecret(legacy));
      return { hasApiKey: true, stored: false, migrated: true };
    }

    const storedRow = await ctx.db
      .query("secrets")
      .withIndex("by_user_name", (q) => q.eq("userId", owner).eq("name", SECRET_LLM_API_KEY))
      .first();
    return { hasApiKey: !!storedRow, stored: false, migrated: false };
  },
});

/**
 * Clear a credential. The secret is deleted from the vault (the settings row
 * never held it); the connection-test outcome is reset as well.
 */
export const clearApiKey = mutation({
  args: {},
  handler: async (ctx) => {
    const userId = await requireUserId(ctx);
    const owner = String(userId);
    const secret = await ctx.db
      .query("secrets")
      .withIndex("by_user_name", (q) => q.eq("userId", owner).eq("name", SECRET_LLM_API_KEY))
      .first();
    if (secret) await ctx.db.delete(secret._id);

    const existing = await ctx.db
      .query("settings")
      .withIndex("by_user", (q) => q.eq("userId", owner))
      .first();
    if (existing) await ctx.db.patch(existing._id, { lastConnectionTest: undefined });
    return { cleared: !!secret };
  },
});

/**
 * Test the connection with the saved settings (or the passed form values).
 * Never logs and never returns the key: the result carries only a code, a
 * message, the model and the latency.
 */
export const testConnectionAction = action({
  args: {
    llmProvider: v.optional(v.union(v.literal("openai"), v.literal("openai-compatible"))),
    llmBaseUrl: v.optional(v.string()),
    llmModel: v.optional(v.string()),
    llmApiKey: v.optional(v.string()), // form value; empty = use stored key
    llmMode: v.union(v.literal("demo"), v.literal("live")),
  },
  handler: async (ctx, args): Promise<ConnectionTestResult> => {
    // Authorization: owner derived from the session (never the payload).
    const userId = await requireUserId(ctx);
    const owner = String(userId);
    const started = Date.now();
    const label = `${args.llmProvider ?? "openai"} · ${args.llmModel || "default"} · ${args.llmMode}`;

    // The form value is normalized before it reaches the provider module, so the
    // test exercises exactly the credential that would be sent; a value that
    // cannot be sent fails fast WITHOUT a provider request.
    const candidate = args.llmApiKey?.trim() ? normalizeAndValidateApiKey(args.llmApiKey) : null;
    if (candidate && !candidate.ok) {
      return {
        ok: false,
        code: candidate.code,
        message: candidate.message as string,
        model: args.llmModel || "",
        latencyMs: Date.now() - started,
        effective: label,
      };
    }

    // The provider call itself lives in the `use node` provider module: it needs
    // the address-level SSRF guard (DNS) and fresh sockets, and it resolves the
    // owner-scoped settings row and encrypted credential on its own, so this
    // action never handles another owner's secret.
    const result = (await ctx.runAction(internal.llm.testConnectionForOwner, {
      userId: owner,
      llmProvider: args.llmProvider,
      llmBaseUrl: args.llmBaseUrl,
      llmModel: args.llmModel,
      llmApiKey: candidate?.ok ? candidate.key : args.llmApiKey,
      llmMode: args.llmMode,
    })) as { ok: boolean; code?: string; message: string; model: string; latencyMs: number };

    // Persist the outcome (no key material).
    await ctx.runMutation(internal.settings.recordConnectionTest, {
      ok: result.ok,
      error: result.ok ? undefined : result.message,
      model: result.model,
      llmMode: args.llmMode,
    });

    return {
      ok: result.ok,
      code: result.code,
      message: result.message,
      model: result.model,
      latencyMs: Date.now() - started,
      effective: label,
    };
  },
});

/** Is the secret vault usable at all? (No value, no key material.) */
export const encryptionStatus = action({
  args: {},
  handler: async (ctx): Promise<{ configured: boolean }> => {
    await requireUserId(ctx);
    return { configured: encryptionKeyConfigured() };
  },
});

/**
 * The owner's approval-notification target, decrypted for the owner only.
 * The URL may embed a token, so it is stored encrypted and never returned by a
 * query — only by this authenticated action.
 */
export const getNotificationTarget = action({
  args: {},
  handler: async (ctx): Promise<{ configured: boolean; webhookUrl: string | null; error?: string }> => {
    const userId = await requireUserId(ctx);
    const row = (await ctx.runQuery(internal.secretStore.readForOwner, {
      userId: String(userId),
      name: SECRET_NOTIFICATION_WEBHOOK,
    })) as VaultRow | null;
    if (!row) return { configured: false, webhookUrl: null };
    try {
      return { configured: true, webhookUrl: await decryptSecret(row.valueCipher) };
    } catch (err) {
      return {
        configured: true,
        webhookUrl: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
});

/** Configure (or clear) the approval-notification webhook. */
export const setNotificationTarget = action({
  args: { webhookUrl: v.union(v.string(), v.null()) },
  handler: async (ctx, args): Promise<{ configured: boolean; host: string | null }> => {
    const userId = await requireUserId(ctx);
    const owner = String(userId);
    const raw = (args.webhookUrl ?? "").trim();

    if (raw === "") {
      await ctx.runMutation(internal.secretStore.removeForOwner, {
        userId: owner,
        name: SECRET_NOTIFICATION_WEBHOOK,
      });
      return { configured: false, host: null };
    }

    const url = parseWebhookUrl(raw);
    await ctx.runMutation(internal.secretStore.putForOwner, {
      userId: owner,
      name: SECRET_NOTIFICATION_WEBHOOK,
      valueCipher: await encryptSecret(url.toString()),
    });
    return { configured: true, host: url.host };
  },
});

/** Persist a connection-test outcome (no key material). Internal only. */
export const recordConnectionTest = internalMutation({
  args: {
    ok: v.boolean(),
    error: v.optional(v.string()),
    model: v.optional(v.string()),
    llmMode: v.union(v.literal("demo"), v.literal("live")),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return;
    const existing = await ctx.db
      .query("settings")
      .withIndex("by_user", (q) => q.eq("userId", String(userId)))
      .first();
    const value = {
      at: Date.now(),
      ok: args.ok,
      error: args.ok ? undefined : args.error,
      model: args.model,
    };
    if (existing) {
      await ctx.db.patch(existing._id, { lastConnectionTest: value });
    } else {
      await ctx.db.insert("settings", {
        userId: String(userId),
        llmMode: args.llmMode,
        lastConnectionTest: value,
      });
    }
  },
});
