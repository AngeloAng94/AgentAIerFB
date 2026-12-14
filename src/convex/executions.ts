import { v } from "convex/values";
import { query, internalMutation } from "./_generated/server";
import { getAuthUserId } from "@convex-dev/auth/server";
import { isOwned, requireOwnedAgent, requireUserId } from "./authz";

/**
 * How long a run may stay `running` without any progress before recovery
 * closes it. Convex actions that die (deploy, timeout, eviction) leave no
 * tombstone, so "running" is not proof of life.
 */
export const STALE_RUNNING_MS = 15 * 60 * 1000;

/**
 * Executions — read surface + stale-run recovery.
 *
 * ── Authoritative writes (audit §12A) ────────────────────────────────────────
 * The runtime's authoritative writes (create / complete / step import / pending
 * state / claim) live ONLY in the internal engine gateway
 * (`enginePersistence`, and its session facade `runtimePersistence`). They are
 * not part of the client API, so a signed-in user cannot forge an execution's
 * output, status or step trace — those columns are only ever written by the
 * server-side engine, from the verified owner resolved server-side.
 *
 * Everything here is a READ (scoped to the caller's own executions) or an
 * INTERNAL recovery job.
 * Ownership is always verified through execution.userId. The client never
 * supplies userId.
 */

/** List executions for an agent (history), scoped to the caller's agents. */
export const listByAgent = query({
  args: { agentId: v.id("agents") },
  handler: async (ctx, args) => {
    await requireOwnedAgent(ctx, args.agentId);
    return await ctx.db
      .query("executions")
      .withIndex("by_agent", (q) => q.eq("agentId", args.agentId))
      .order("desc")
      .collect();
  },
});

/** List executions of the authenticated user (all their agents). */
export const listByUser = query({
  args: {},
  handler: async (ctx) => {
    const userId = await requireUserId(ctx);
    return await ctx.db
      .query("executions")
      .withIndex("by_user", (q) => q.eq("userId", String(userId)))
      .order("desc")
      .collect();
  },
});

/**
 * Get one execution with its full step trace.
 * Returns null for executions the caller does not own.
 */
export const get = query({
  args: { executionId: v.id("executions") },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const execution = await ctx.db.get(args.executionId);
    if (!execution || !isOwned(execution.userId, userId)) return null;
    const steps = await ctx.db
      .query("executionSteps")
      .withIndex("by_execution", (q) => q.eq("executionId", args.executionId))
      .order("asc")
      .collect();
    return { ...execution, steps };
  },
});

/**
 * Lightweight, owner-scoped status read (no step trace).
 * Used by the runtime's cancellation checkpoints and the Test Lab's live
 * lifecycle subscription. Returns `null` when the caller does not own the
 * execution, so it never leaks another user's run.
 */
export const status = query({
  args: { executionId: v.id("executions") },
  handler: async (ctx, args): Promise<string | null> => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const execution = await ctx.db.get(args.executionId);
    if (!execution || !isOwned(execution.userId, userId)) return null;
    return execution.status;
  },
});

/**
 * Recover executions that died while marked `running`.
 *
 * Without this a crashed run stays `running` forever: the UI shows a live
 * spinner, the deployment API reports a non-terminal status, and nothing ever
 * closes it. Recovery is idempotent (it only ever moves `running` → `failed`)
 * and NEVER resumes a side effect — an interrupted tool call stays interrupted.
 */
export const recoverStale = internalMutation({
  args: { now: v.optional(v.number()), limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const now = args.now ?? Date.now();
    const running = await ctx.db
      .query("executions")
      .withIndex("by_status", (q) => q.eq("status", "running"))
      .take(args.limit ?? 50);

    const recovered: string[] = [];
    for (const execution of running) {
      const lastSeen = Math.max(execution.lastHeartbeatAt ?? 0, execution.startedAt);
      if (now - lastSeen < STALE_RUNNING_MS) continue;
      await ctx.db.patch(execution._id, {
        status: "failed",
        completedAt: now,
        output:
          "EXECUTION_TIMEOUT:The run stopped making progress and was closed by the recovery job. Interrupted tool calls are not resumed automatically.",
        error: {
          code: "EXECUTION_TIMEOUT",
          message: "The run was interrupted (no heartbeat) and closed by recovery.",
        },
      });
      recovered.push(String(execution._id));
    }
    return { recovered: recovered.length, executionIds: recovered };
  },
});
