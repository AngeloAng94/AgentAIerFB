import { v } from "convex/values";
import { internalQuery, query } from "./_generated/server";
import { requireUserId } from "./authz";

/**
 * Tool registry — read-only definitions shared by all agents.
 *
 * The registry is intentionally GLOBAL (built-in tool definitions), so there is
 * no per-user ownership here; the only requirement is an authenticated caller,
 * which prevents anonymous enumeration. Nothing in this module can mutate a
 * tool definition: writes only happen through the idempotent seed.
 */

/** List all tools (registry definitions). */
export const list = query({
  args: {},
  handler: async (ctx) => {
    await requireUserId(ctx);
    return await ctx.db.query("tools").collect();
  },
});

/** Get a tool by internal id. */
export const get = query({
  args: { toolId: v.id("tools") },
  handler: async (ctx, args) => {
    await requireUserId(ctx);
    return await ctx.db.get(args.toolId);
  },
});

/** Get tools by category. */
export const listByCategory = query({
  args: { category: v.string() },
  handler: async (ctx, args) => {
    await requireUserId(ctx);
    return await ctx.db
      .query("tools")
      .withIndex("by_category", (q) => q.eq("category", args.category))
      .collect();
  },
});

/** Get a tool by display name (used for name→toolId resolution). */
export const getByName = query({
  args: { name: v.string() },
  handler: async (ctx, args) => {
    await requireUserId(ctx);
    const allTools = await ctx.db.query("tools").collect();
    return allTools.find((t) => t.name === args.name) ?? null;
  },
});

/**
 * Registry definitions for contexts with no Convex Auth identity.
 *
 * Server only (internal): the runtime loads the registry for a deployment run
 * (external API / webhook) where the caller is a verified API key, not a
 * session. Read-only and identical to what an authenticated caller sees; the
 * table is global, so there is nothing per-user to leak.
 */
export const listInternal = internalQuery({
  args: {},
  handler: async (ctx) => await ctx.db.query("tools").collect(),
});
