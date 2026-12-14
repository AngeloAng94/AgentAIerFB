import { v } from "convex/values";
import { query, mutation, internalMutation } from "./_generated/server";
import { requireOwnedApproval, requireOwnedExecution } from "./authz";

/**
 * Human-in-the-loop approvals.
 *
 * Ownership is verified through approval → execution → user; a client cannot
 * read or decide approvals belonging to someone else's execution.
 *
 * A pending gate is not open forever: every approval carries `expiresAt`, and
 * an expired gate is closed by the sweep (`expireDue`, driven by the Convex
 * cron) so a paused run can never wait indefinitely for a human who never
 * answers.
 */

/** Default validity of a pending gate (24h); operator-overridable. */
export const APPROVAL_TTL_MS_DEFAULT = 24 * 60 * 60 * 1000;

/** Effective TTL for a new approval. */
export function approvalTtlMs(env: Record<string, string | undefined> = process.env): number {
  const raw = Number(env.AGENTAIER_APPROVAL_TTL_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : APPROVAL_TTL_MS_DEFAULT;
}

/** When a gate created at `now` stops being decidable. */
export function approvalExpiresAt(
  now: number,
  env: Record<string, string | undefined> = process.env,
): number {
  return now + approvalTtlMs(env);
}

/** Create a pending approval record (with its expiry). */
export const create = mutation({
  args: {
    executionId: v.id("executions"),
    stepOrder: v.number(),
    toolName: v.string(),
    reason: v.string(),
    toolInput: v.optional(v.any()),
  },
  handler: async (ctx, args) => {
    await requireOwnedExecution(ctx, args.executionId);
    const now = Date.now();
    const approvalId = await ctx.db.insert("approvals", {
      ...args,
      status: "pending",
      createdAt: now,
      expiresAt: approvalExpiresAt(now),
    });
    // Link the approval to the execution for resume
    await ctx.db.patch(args.executionId, { pendingApprovalId: approvalId });
    return approvalId;
  },
});

/** Decide an approval. The runtime action performs the actual resume. */
export const decide = mutation({
  args: {
    approvalId: v.id("approvals"),
    approved: v.boolean(),
  },
  handler: async (ctx, args) => {
    const approval = await requireOwnedApproval(ctx, args.approvalId);
    if (approval.status !== "pending") {
      throw new Error("This approval has already been decided.");
    }
    if (approval.expiresAt <= Date.now()) {
      // Expired gates are closed, never silently approved.
      await ctx.db.patch(args.approvalId, { status: "expired", decidedAt: Date.now() });
      throw new Error("APPROVAL_EXPIRED:This approval has expired and can no longer be decided.");
    }
    await ctx.db.patch(args.approvalId, {
      status: args.approved ? "approved" : "rejected",
      decidedAt: Date.now(),
    });
    return { ok: true };
  },
});

/** List approvals for an execution. */
export const listByExecution = query({
  args: { executionId: v.id("executions") },
  handler: async (ctx, args) => {
    await requireOwnedExecution(ctx, args.executionId);
    return await ctx.db
      .query("approvals")
      .withIndex("by_execution", (q) => q.eq("executionId", args.executionId))
      .collect();
  },
});

// ── Internal surface ─────────────────────────────────────────────────────────

/**
 * Record that the human was notified about a pending gate (auditability).
 * Internal: only the runtime delivery path calls it.
 */
export const markNotified = internalMutation({
  args: { userId: v.string(), approvalId: v.id("approvals"), at: v.number() },
  handler: async (ctx, args) => {
    const approval = await ctx.db.get(args.approvalId);
    if (!approval) return { updated: false };
    const execution = await ctx.db.get(approval.executionId);
    if (!execution || execution.userId !== args.userId) return { updated: false };
    await ctx.db.patch(args.approvalId, { notifiedAt: args.at });
    return { updated: true };
  },
});

/**
 * Close every pending approval whose TTL elapsed.
 *
 * A run paused at a gate that nobody answered is cancelled explicitly (with a
 * coded reason) instead of staying in `waiting_approval` forever. Driven by the
 * cron, and callable with an explicit `now` so the behaviour is deterministic
 * in tests.
 */
export const expireDue = internalMutation({
  args: { now: v.optional(v.number()), limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const now = args.now ?? Date.now();
    const pending = await ctx.db
      .query("approvals")
      .withIndex("by_status", (q) => q.eq("status", "pending"))
      .take(args.limit ?? 50);

    let expired = 0;
    const closedExecutions: string[] = [];
    for (const approval of pending) {
      if (approval.expiresAt > now) continue;
      await ctx.db.patch(approval._id, { status: "expired", decidedAt: now });
      expired += 1;

      const execution = await ctx.db.get(approval.executionId);
      if (!execution || execution.status !== "waiting_approval") continue;

      const steps = await ctx.db
        .query("executionSteps")
        .withIndex("by_execution", (q) => q.eq("executionId", approval.executionId))
        .collect();
      const pendingStep = steps.find((step) => step.status === "awaiting-approval");
      if (pendingStep) {
        await ctx.db.patch(pendingStep._id, {
          status: "failed",
          approved: false,
          output: "APPROVAL_EXPIRED:No human decided this step before it expired.",
        });
      }
      await ctx.db.patch(approval.executionId, {
        status: "cancelled",
        completedAt: now,
        output: `APPROVAL_EXPIRED:${approval.toolName} was not approved in time.`,
        error: { code: "APPROVAL_EXPIRED", message: "The approval gate expired." },
      });
      closedExecutions.push(String(approval.executionId));
    }

    return { expired, closedExecutions };
  },
});
