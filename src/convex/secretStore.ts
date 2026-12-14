import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { internalMutation, internalQuery, query } from "./_generated/server";
import { requireUserId } from "./authz";
import { SECRET_LLM_API_KEY, SECRET_NOTIFICATION_WEBHOOK } from "./secretNames";

/**
 * Encrypted secret store — the ONLY place a persisted third-party credential
 * lives (LLM provider key, approval-notification target, future integrations).
 *
 * Contract enforced here and asserted by the tests:
 *   • `valueCipher` is AES-256-GCM ciphertext produced by `secretVault`; the
 *     plaintext exists only inside a Node action for the duration of a call;
 *   • NO function in this module returns a value: presence, name and timestamp
 *     only, so a compromised client query cannot read a secret even by accident;
 *   • reads/writes are scoped to the authenticated user (client) or to an
 *     explicitly verified owner (internal callers, e.g. the runtime);
 *   • the encryption key is deployment configuration, never stored here.
 */

/** Owner-facing status: what is configured, never what it is. */
export const status = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      return { names: [] as string[], hasLlmKey: false, hasNotificationWebhook: false };
    }
    const rows = await ctx.db
      .query("secrets")
      .withIndex("by_user", (q) => q.eq("userId", String(userId)))
      .collect();
    const names = rows.map((row) => row.name).sort();
    return {
      names,
      hasLlmKey: names.includes(SECRET_LLM_API_KEY),
      hasNotificationWebhook: names.includes(SECRET_NOTIFICATION_WEBHOOK),
    };
  },
});

/**
 * Owner-facing inventory (names + timestamps). Available for auditability:
 * the owner can see WHICH secrets exist and when they were last rotated.
 */
export const list = query({
  args: {},
  handler: async (ctx) => {
    const userId = await requireUserId(ctx);
    const rows = await ctx.db
      .query("secrets")
      .withIndex("by_user", (q) => q.eq("userId", String(userId)))
      .collect();
    return rows
      .map((row) => ({
        name: row.name,
        updatedAt: row.updatedAt,
        createdAt: row.createdAt,
        /** The stored value is always ciphertext; this is its class, not it. */
        algorithm: "aes-256-gcm",
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  },
});

// ── Internal surface (never reachable from a client) ─────────────────────────

/** Ciphertext row for a verified owner. Internal only. */
export const readForOwner = internalQuery({
  args: { userId: v.string(), name: v.string() },
  handler: async (ctx, args) => {
    const row = await ctx.db
      .query("secrets")
      .withIndex("by_user_name", (q) => q.eq("userId", args.userId).eq("name", args.name))
      .first();
    if (!row) return null;
    return { name: row.name, valueCipher: row.valueCipher, updatedAt: row.updatedAt };
  },
});

/** Names the verified owner has stored (presence only). Internal only. */
export const namesForOwner = internalQuery({
  args: { userId: v.string() },
  handler: async (ctx, args): Promise<string[]> => {
    const rows = await ctx.db
      .query("secrets")
      .withIndex("by_user", (q) => q.eq("userId", args.userId))
      .collect();
    return rows.map((row) => row.name).sort();
  },
});

/** Upsert a ciphertext for a verified owner. Internal only. */
export const putForOwner = internalMutation({
  args: { userId: v.string(), name: v.string(), valueCipher: v.string() },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("secrets")
      .withIndex("by_user_name", (q) => q.eq("userId", args.userId).eq("name", args.name))
      .first();
    const now = Date.now();
    if (existing) {
      await ctx.db.patch(existing._id, { valueCipher: args.valueCipher, updatedAt: now });
      return { id: existing._id, created: false };
    }
    const id = await ctx.db.insert("secrets", {
      userId: args.userId,
      name: args.name,
      valueCipher: args.valueCipher,
      createdAt: now,
      updatedAt: now,
    });
    return { id, created: true };
  },
});

/** Remove a secret for a verified owner (idempotent). Internal only. */
export const removeForOwner = internalMutation({
  args: { userId: v.string(), name: v.string() },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("secrets")
      .withIndex("by_user_name", (q) => q.eq("userId", args.userId).eq("name", args.name))
      .first();
    if (existing) await ctx.db.delete(existing._id);
    return { removed: !!existing };
  },
});
