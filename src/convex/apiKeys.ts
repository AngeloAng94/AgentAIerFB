import { v } from "convex/values";
import { action, internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { internal } from "./_generated/api";
import { getAuthUserId } from "@convex-dev/auth/server";
import { requireUserId } from "./authz";
import {
  API_KEY_SCOPE,
  apiKeyIdentity,
  generateApiKey,
  hashApiKey,
  maskApiKey,
} from "../lib/agent/apiKey";
import type { Doc, Id } from "./_generated/dataModel";

/**
 * Deployment API credentials.
 *
 * Security contract (enforced here and asserted by the tests):
 *   • the raw secret is generated server-side and returned exactly once;
 *   • only its SHA-256 hash is stored — never the secret;
 *   • no query returns the hash or the secret (only prefix/last4 for display);
 *   • keys are scoped to ONE deployment and always checked against the owning
 *     user, so a key can never reach another user's deployment;
 *   • revoke/rotate are ownership-checked; rotation keeps the old key valid
 *     until its revocation is committed.
 */

/** Public, non-secret view of a key. */
function publicKey(key: Doc<"apiKeys">) {
  return {
    _id: key._id,
    name: key.name,
    masked: maskApiKey(key.prefix, key.last4),
    scope: key.scope,
    createdAt: key.createdAt,
    lastUsedAt: key.lastUsedAt ?? null,
    revokedAt: key.revokedAt ?? null,
    status: key.revokedAt ? ("revoked" as const) : ("active" as const),
  };
}

export const list = query({
  args: { deploymentId: v.id("deployments") },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];
    const deployment = await ctx.db.get(args.deploymentId);
    if (!deployment || deployment.userId !== String(userId)) return [];
    const keys = await ctx.db
      .query("apiKeys")
      .withIndex("by_deployment", (q) => q.eq("deploymentId", args.deploymentId))
      .order("desc")
      .collect();
    return keys.map(publicKey);
  },
});

/** Create a key. The raw secret is in the return value and nowhere else. */
export interface CreatedApiKey {
  apiKeyId: Id<"apiKeys">;
  apiKey: string;
  masked: string;
  scope: string;
  note: string;
}

export const create = action({
  args: { deploymentId: v.id("deployments"), name: v.optional(v.string()) },
  handler: async (ctx, args): Promise<CreatedApiKey> => {
    const userId = await requireUserId(ctx);
    const deployment = await ctx.runQuery(internal.apiKeys.deploymentOwnedBy, {
      deploymentId: args.deploymentId,
      userId: String(userId),
    });
    if (!deployment) throw new Error("NOT_FOUND:Deployment not found.");

    const raw = generateApiKey();
    const identity = apiKeyIdentity(raw);
    const apiKeyId: Id<"apiKeys"> = await ctx.runMutation(internal.apiKeys.insert, {
      userId: String(userId),
      deploymentId: args.deploymentId,
      name: args.name?.trim() || "Default key",
      keyHash: hashApiKey(raw),
      prefix: identity.prefix,
      last4: identity.last4,
      scope: API_KEY_SCOPE,
    });

    return {
      apiKeyId,
      apiKey: raw,
      masked: maskApiKey(identity.prefix, identity.last4),
      scope: API_KEY_SCOPE,
      note: "Copy this key now: it is shown only once and never stored in clear text.",
    };
  },
});

/** Revoke a key (idempotent). */
export const revoke = mutation({
  args: { apiKeyId: v.id("apiKeys") },
  handler: async (ctx, args) => {
    const userId = await requireUserId(ctx);
    const key = await ctx.db.get(args.apiKeyId);
    if (!key || key.userId !== String(userId)) throw new Error("NOT_FOUND:API key not found.");
    if (!key.revokedAt) {
      await ctx.db.patch(args.apiKeyId, { revokedAt: Date.now() });
    }
    return { apiKeyId: args.apiKeyId, status: "revoked" as const };
  },
});

/** Revoke the old key and issue a replacement (secret shown once). */
export const rotate = action({
  args: { apiKeyId: v.id("apiKeys"), name: v.optional(v.string()) },
  handler: async (ctx, args): Promise<CreatedApiKey & { revokedKeyId: Id<"apiKeys"> }> => {
    const userId = await requireUserId(ctx);
    const existing: Doc<"apiKeys"> | null = await ctx.runQuery(internal.apiKeys.ownedById, {
      apiKeyId: args.apiKeyId,
      userId: String(userId),
    });
    if (!existing) throw new Error("NOT_FOUND:API key not found.");

    const raw = generateApiKey();
    const identity = apiKeyIdentity(raw);
    const apiKeyId: Id<"apiKeys"> = await ctx.runMutation(internal.apiKeys.rotateIn, {
      previousKeyId: args.apiKeyId,
      userId: String(userId),
      deploymentId: existing.deploymentId,
      name: args.name?.trim() || existing.name,
      keyHash: hashApiKey(raw),
      prefix: identity.prefix,
      last4: identity.last4,
      scope: existing.scope,
    });

    return {
      apiKeyId,
      apiKey: raw,
      masked: maskApiKey(identity.prefix, identity.last4),
      scope: existing.scope,
      revokedKeyId: args.apiKeyId,
      note: "The previous key was revoked. Copy the new key now: it is shown only once.",
    };
  },
});

// ── Internal surface (never reachable from a client) ─────────────────────────

export const deploymentOwnedBy = internalQuery({
  args: { deploymentId: v.id("deployments"), userId: v.string() },
  handler: async (ctx, args): Promise<Doc<"deployments"> | null> => {
    const deployment = await ctx.db.get(args.deploymentId);
    if (!deployment || deployment.userId !== args.userId) return null;
    return deployment;
  },
});

export const ownedById = internalQuery({
  args: { apiKeyId: v.id("apiKeys"), userId: v.string() },
  handler: async (ctx, args): Promise<Doc<"apiKeys"> | null> => {
    const key = await ctx.db.get(args.apiKeyId);
    if (!key || key.userId !== args.userId) return null;
    return key;
  },
});

export const insert = internalMutation({
  args: {
    userId: v.string(),
    deploymentId: v.id("deployments"),
    name: v.string(),
    keyHash: v.string(),
    prefix: v.string(),
    last4: v.string(),
    scope: v.string(),
    rotatedFrom: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<Id<"apiKeys">> => {
    return await ctx.db.insert("apiKeys", { ...args, createdAt: Date.now() });
  },
});

export const rotateIn = internalMutation({
  args: {
    previousKeyId: v.id("apiKeys"),
    userId: v.string(),
    deploymentId: v.id("deployments"),
    name: v.string(),
    keyHash: v.string(),
    prefix: v.string(),
    last4: v.string(),
    scope: v.string(),
  },
  handler: async (ctx, args): Promise<Id<"apiKeys">> => {
    const previous = await ctx.db.get(args.previousKeyId);
    if (previous && previous.userId === args.userId && !previous.revokedAt) {
      await ctx.db.patch(args.previousKeyId, { revokedAt: Date.now() });
    }
    return await ctx.db.insert("apiKeys", {
      userId: args.userId,
      deploymentId: args.deploymentId,
      name: args.name,
      keyHash: args.keyHash,
      prefix: args.prefix,
      last4: args.last4,
      scope: args.scope,
      rotatedFrom: String(args.previousKeyId),
      createdAt: Date.now(),
    });
  },
});

/**
 * Resolve a presented secret to its key record. Internal only: the result
 * carries the owner and the deployment the key is scoped to.
 */
export interface ResolvedApiKey {
  _id: Id<"apiKeys">;
  userId: string;
  deploymentId: Id<"deployments">;
  scope: string;
  revokedAt: number | null;
}

export const findByHash = internalQuery({
  args: { keyHash: v.string() },
  handler: async (ctx, args): Promise<ResolvedApiKey | null> => {
    const key = await ctx.db
      .query("apiKeys")
      .withIndex("by_hash", (q) => q.eq("keyHash", args.keyHash))
      .first();
    if (!key) return null;
    return {
      _id: key._id,
      userId: key.userId,
      deploymentId: key.deploymentId,
      scope: key.scope,
      revokedAt: key.revokedAt ?? null,
    };
  },
});

export const touch = internalMutation({
  args: { apiKeyId: v.id("apiKeys") },
  handler: async (ctx, args) => {
    const key = await ctx.db.get(args.apiKeyId);
    if (!key) return;
    await ctx.db.patch(args.apiKeyId, { lastUsedAt: Date.now() });
  },
});
