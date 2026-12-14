import { v } from "convex/values";
import { internalMutation, mutation } from "./_generated/server";
import { requireUserId } from "./authz";

/**
 * Rate limiting / usage guard — minimal V1 safety controls.
 *
 * NOT a billing system: there are no tiers, balances or invoices. There is one
 * fixed-window counter per key, and crossing a limit produces an explicit coded
 * error instead of silently degrading the product.
 *
 * The counter is incremented inside ONE mutation, and Convex mutations are
 * serializable, so two concurrent callers can never both slip past the last
 * available slot.
 */

export interface LimitDecision {
  allowed: boolean;
  used: number;
  limit: number;
  /** Milliseconds until the window resets (0 when allowed). */
  retryAfterMs: number;
}

/** Coded refusal used by every caller (HTTP surface maps it to 429). */
export function rateLimitMessage(key: string, decision: LimitDecision): string {
  return `RATE_LIMIT_EXCEEDED: ${key} reached its limit of ${decision.limit} per window. Retry in ${Math.ceil(
    decision.retryAfterMs / 1000,
  )}s.`;
}

/** Consume one slot for `key`, or report that the window is exhausted. */
export const consumeInternal = internalMutation({
  args: {
    key: v.string(),
    limit: v.number(),
    windowMs: v.number(),
  },
  handler: async (ctx, args): Promise<LimitDecision> => {
    const now = Date.now();
    const windowMs = Math.max(1, Math.floor(args.windowMs));
    const windowStart = Math.floor(now / windowMs) * windowMs;
    const bucket = await ctx.db
      .query("rateLimitCounters")
      .withIndex("by_key_window", (q) => q.eq("key", args.key).eq("windowStart", windowStart))
      .first();

    const used = bucket?.count ?? 0;
    if (used >= args.limit) {
      return {
        allowed: false,
        used,
        limit: args.limit,
        retryAfterMs: Math.max(0, windowStart + windowMs - now),
      };
    }
    if (bucket) await ctx.db.patch(bucket._id, { count: used + 1, updatedAt: now });
    else {
      await ctx.db.insert("rateLimitCounters", {
        key: args.key,
        windowStart,
        count: 1,
        updatedAt: now,
      });
    }
    return { allowed: true, used: used + 1, limit: args.limit, retryAfterMs: 0 };
  },
});

/**
 * Session-scoped variant: the key is derived from the authenticated user, so a
 * caller can only ever spend its OWN quota. Used by the in-product run path.
 */
export const consumeForUser = mutation({
  args: {
    scope: v.string(),
    limit: v.number(),
    windowMs: v.number(),
  },
  handler: async (ctx, args): Promise<LimitDecision> => {
    const userId = await requireUserId(ctx);
    const now = Date.now();
    const windowMs = Math.max(1, Math.floor(args.windowMs));
    const windowStart = Math.floor(now / windowMs) * windowMs;
    const key = `${args.scope}:${String(userId)}`;
    const bucket = await ctx.db
      .query("rateLimitCounters")
      .withIndex("by_key_window", (q) => q.eq("key", key).eq("windowStart", windowStart))
      .first();

    const used = bucket?.count ?? 0;
    if (used >= args.limit) {
      return {
        allowed: false,
        used,
        limit: args.limit,
        retryAfterMs: Math.max(0, windowStart + windowMs - now),
      };
    }
    if (bucket) await ctx.db.patch(bucket._id, { count: used + 1, updatedAt: now });
    else {
      await ctx.db.insert("rateLimitCounters", {
        key,
        windowStart,
        count: 1,
        updatedAt: now,
      });
    }
    return { allowed: true, used: used + 1, limit: args.limit, retryAfterMs: 0 };
  },
});
