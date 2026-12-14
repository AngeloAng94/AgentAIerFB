import { v } from "convex/values";
import { query, internalMutation, internalQuery } from "./_generated/server";
import { requireOwnedExecution } from "./authz";

/**
 * Approval notification audit trail.
 *
 * Answering "was a human really told?" from the database — not from logs — is
 * what turns the notification channel from a claim into an auditable fact. Every
 * delivery attempt is a row: channel, destination HOST (the full URL stays
 * encrypted in the vault), status, HTTP status and a coded detail.
 *
 * Idempotency: one gate produces at most one delivery attempt, enforced by
 * `beginDelivery` (a row per approval that is not in `failed` state is reused
 * instead of starting a second delivery).
 */

/** The caller's own delivery trail for one execution (owner-scoped). */
export const listByExecution = query({
  args: { executionId: v.id("executions") },
  handler: async (ctx, args) => {
    await requireOwnedExecution(ctx, args.executionId);
    return await ctx.db
      .query("approvalNotifications")
      .withIndex("by_execution", (q) => q.eq("executionId", args.executionId))
      .collect();
  },
});

/** Internal: the delivery state of one approval (used by the runtime + tests). */
export const forApproval = internalQuery({
  args: { approvalId: v.id("approvals") },
  handler: async (ctx, args) => {
    return await ctx.db
      .query("approvalNotifications")
      .withIndex("by_approval", (q) => q.eq("approvalId", args.approvalId))
      .first();
  },
});

/**
 * Claim the one delivery for a gate. Returns `duplicate: true` when a delivery
 * already exists for this approval (pending or delivered), so a re-entrant call
 * never produces a second notification.
 */
export const beginDelivery = internalMutation({
  args: {
    userId: v.string(),
    approvalId: v.id("approvals"),
    executionId: v.id("executions"),
    channel: v.string(),
    targetHost: v.string(),
    idempotencyKey: v.string(),
  },
  handler: async (ctx, args) => {
    // Ownership is re-checked against the stored rows, never the payload.
    const approval = await ctx.db.get(args.approvalId);
    if (!approval || String(approval.executionId) !== String(args.executionId)) {
      return { duplicate: true, deliveryId: null };
    }
    const execution = await ctx.db.get(args.executionId);
    if (!execution || execution.userId !== args.userId) {
      return { duplicate: true, deliveryId: null };
    }

    const existing = await ctx.db
      .query("approvalNotifications")
      .withIndex("by_approval", (q) => q.eq("approvalId", args.approvalId))
      .first();

    if (existing && existing.status !== "failed") {
      return { duplicate: true, deliveryId: existing._id };
    }
    if (existing) {
      // A previous attempt failed: this is a retry of the SAME gate.
      await ctx.db.patch(existing._id, {
        status: "pending",
        attempts: existing.attempts + 1,
        detail: undefined,
        httpStatus: undefined,
      });
      return { duplicate: false, deliveryId: existing._id };
    }

    const deliveryId = await ctx.db.insert("approvalNotifications", {
      approvalId: args.approvalId,
      executionId: args.executionId,
      userId: args.userId,
      channel: args.channel,
      targetHost: args.targetHost,
      idempotencyKey: args.idempotencyKey,
      status: "pending",
      attempts: 1,
      createdAt: Date.now(),
    });
    return { duplicate: false, deliveryId };
  },
});

/** Record the outcome of a delivery (delivered / failed / skipped). */
export const finishDelivery = internalMutation({
  args: {
    userId: v.string(),
    deliveryId: v.id("approvalNotifications"),
    status: v.union(
      v.literal("delivered"),
      v.literal("failed"),
      v.literal("skipped"),
    ),
    httpStatus: v.optional(v.number()),
    detail: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const row = await ctx.db.get(args.deliveryId);
    if (!row || row.userId !== args.userId) return { updated: false };
    await ctx.db.patch(args.deliveryId, {
      status: args.status,
      httpStatus: args.httpStatus,
      detail: args.detail,
      deliveredAt: args.status === "delivered" ? Date.now() : undefined,
    });
    return { updated: true };
  },
});
