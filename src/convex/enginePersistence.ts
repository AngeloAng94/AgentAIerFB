import { v } from "convex/values";
import { internalMutation, internalQuery } from "./_generated/server";
import { executionOriginValidator } from "./schema";
import { approvalExpiresAt } from "./approvals";
import type { Id } from "./_generated/dataModel";

/**
 * Engine persistence gateway — INTERNAL ONLY.
 *
 * The runtime persits a run through this module when the execution was started
 * by a deployment (external API / webhook) instead of a signed-in session.
 *
 * Why a separate module: in an HTTP action there is no Convex Auth identity, so
 * `getAuthUserId` cannot be the authorization authority. The caller is instead
 * verified as follows:
 *
 *   1. the deployment API key is validated (hash lookup) in the public API —
 *      the key record carries the owner;
 *   2. the owner id resolved from that key is passed down here;
 *   3. every function re-checks ownership against the stored row before writing.
 *
 * No client-supplied `userId` ever reaches these functions, they are not part of
 * the public API surface, and they write the SAME tables with the SAME
 * invariants as the public mutations the Test Lab uses. There is still exactly
 * one runtime, one approvals model and one execution history.
 */

function denied(resource: string): never {
  throw new Error(`NOT_FOUND:${resource} not found.`);
}

/**
 * A settled run is terminal. Once an execution reaches one of these statuses it
 * is NEVER rewritten — in particular a `cancelled` run stays cancelled even when
 * the execution loop finishes afterwards and reports `completed`/`failed`.
 */
const TERMINAL_EXECUTION_STATUSES = new Set(["completed", "failed", "cancelled"]);

function requireOwner(rowUserId: string | undefined, userId: string, resource: string): void {
  if (!rowUserId || rowUserId !== userId) denied(resource);
}

/** Raw owner settings (includes the provider key; internal only). */
export const ownerSettings = internalQuery({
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

/** Agent document, verified against the owner derived from the API key. */
export const getAgentForOwner = internalQuery({
  args: { userId: v.string(), agentId: v.id("agents") },
  handler: async (ctx, args) => {
    const agent = await ctx.db.get(args.agentId);
    if (!agent) denied("Agent");
    requireOwner(agent.userId, args.userId, "Agent");
    return agent;
  },
});

/**
 * Agent document merged with the PINNED version snapshot. This is what makes
 * version pinning real: the run compiles the specification of the deployed
 * version, not whatever the agent currently points at.
 */
export const pinnedAgentForOwner = internalQuery({
  args: { userId: v.string(), agentId: v.id("agents"), version: v.number() },
  handler: async (ctx, args) => {
    const agent = await ctx.db.get(args.agentId);
    if (!agent) denied("Agent");
    requireOwner(agent.userId, args.userId, "Agent");

    const versions = await ctx.db
      .query("agentVersions")
      .withIndex("by_agent", (q) => q.eq("agentId", args.agentId))
      .collect();
    const pinned = versions.find((row) => row.version === args.version);
    if (!pinned) throw new Error(`VERSION_NOT_FOUND:Agent version ${args.version} not found.`);

    const spec = (pinned.specification ?? {}) as Record<string, unknown>;
    return {
      agent: {
        ...agent,
        name: spec.name ? String(spec.name) : agent.name,
        goal: spec.goal ? String(spec.goal) : agent.goal,
        version: pinned.version,
        specification: spec,
      },
      versionId: pinned._id,
      version: pinned.version,
      specification: spec,
    };
  },
});

export const agentVersionId = internalQuery({
  args: { agentId: v.id("agents"), version: v.number() },
  handler: async (ctx, args) => {
    const versions = await ctx.db
      .query("agentVersions")
      .withIndex("by_agent", (q) => q.eq("agentId", args.agentId))
      .collect();
    return versions.find((row) => row.version === args.version)?._id ?? null;
  },
});

export const createExecution = internalMutation({
  args: {
    userId: v.string(),
    agentId: v.id("agents"),
    agentVersion: v.number(),
    input: v.string(),
    mode: v.union(v.literal("demo"), v.literal("live")),
    deploymentId: v.optional(v.id("deployments")),
    origin: v.optional(executionOriginValidator),
    metadata: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const agent = await ctx.db.get(args.agentId);
    if (!agent) denied("Agent");
    requireOwner(agent.userId, args.userId, "Agent");

    // The pinned version must really exist: an external run may never be
    // attached to a version number that has no immutable snapshot.
    const versions = await ctx.db
      .query("agentVersions")
      .withIndex("by_agent", (q) => q.eq("agentId", args.agentId))
      .collect();
    const pinned = versions.find((row) => row.version === args.agentVersion);
    if (!pinned) throw new Error(`VERSION_NOT_FOUND:Agent version ${args.agentVersion} not found.`);

    const now = Date.now();
    return await ctx.db.insert("executions", {
      agentId: args.agentId,
      agentVersion: pinned.version,
      // The immutable snapshot the run is compiled from — pinning proof.
      agentVersionId: pinned._id,
      userId: args.userId,
      deploymentId: args.deploymentId,
      origin: args.origin,
      metadata: args.metadata,
      input: args.input,
      mode: args.mode,
      status: "running",
      startedAt: now,
      lastHeartbeatAt: now,
    });
  },
});

/**
 * Capture (or clear) the run state of a paused execution — sessionless runs.
 * Same contract as the session-scoped mutation the Test Lab uses.
 */
export const savePendingState = internalMutation({
  args: {
    userId: v.string(),
    executionId: v.id("executions"),
    pendingState: v.optional(v.any()),
  },
  handler: async (ctx, args) => {
    const execution = await ctx.db.get(args.executionId);
    if (!execution) denied("Execution");
    requireOwner(execution.userId, args.userId, "Execution");
    await ctx.db.patch(args.executionId, {
      pendingState: args.pendingState,
      lastHeartbeatAt: Date.now(),
    });
  },
});

/** Fetch the agent document + a specific immutable version (pinned resume). */
export const versionExists = internalQuery({
  args: { agentId: v.id("agents"), version: v.number() },
  handler: async (ctx, args) => {
    const versions = await ctx.db
      .query("agentVersions")
      .withIndex("by_agent", (q) => q.eq("agentId", args.agentId))
      .collect();
    return versions.some((row) => row.version === args.version);
  },
});

export const completeExecution = internalMutation({
  args: {
    userId: v.string(),
    executionId: v.id("executions"),
    status: v.union(
      v.literal("completed"),
      v.literal("failed"),
      v.literal("waiting_approval"),
      v.literal("cancelled"),
    ),
    output: v.optional(v.string()),
    error: v.optional(v.object({ code: v.string(), message: v.string() })),
    duration: v.optional(v.number()),
    tokenUsage: v.optional(
      v.object({ prompt: v.number(), completion: v.number(), total: v.number() }),
    ),
    toolIdsUsed: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args) => {
    const execution = await ctx.db.get(args.executionId);
    if (!execution) denied("Execution");
    requireOwner(execution.userId, args.userId, "Execution");
    // Terminal protection: NEVER overwrite a settled run. This is what makes
    // cancellation real — the loop may still be unwinding when it tries to
    // persist `completed`, and it must not resurrect a cancelled execution.
    if (TERMINAL_EXECUTION_STATUSES.has(execution.status)) return;
    await ctx.db.patch(args.executionId, {
      status: args.status,
      output: args.output,
      error: args.error,
      completedAt: Date.now(),
      duration: args.duration,
      tokenUsage: args.tokenUsage,
      ...(args.toolIdsUsed !== undefined ? { toolIdsUsed: args.toolIdsUsed } : {}),
    });
  },
});

/**
 * Has this run been cancelled? The runtime asks this before every model call,
 * every tool execution and every consequential side effect, so an observed
 * cancellation stops the loop instead of merely labelling it.
 */
export const isCancelled = internalQuery({
  args: { userId: v.string(), executionId: v.id("executions") },
  handler: async (ctx, args): Promise<boolean> => {
    const execution = await ctx.db.get(args.executionId);
    if (!execution) return false;
    if (execution.userId !== args.userId) return false;
    return execution.status === "cancelled";
  },
});

/**
 * Claim a paused run for resume — EXACTLY ONCE (sessionless/internal form).
 *
 * Compare-and-set inside a single mutation: only the first caller sees
 * `waiting_approval` and moves the run to `running`; every concurrent or
 * repeated approval (retry, double click, duplicate webhook delivery) gets
 * `claimed: false` and must not execute the approved tool again. Convex
 * mutations are serializable, so the transition is atomic.
 */
export const claimResume = internalMutation({
  args: { userId: v.string(), executionId: v.id("executions") },
  handler: async (ctx, args) => {
    const execution = await ctx.db.get(args.executionId);
    if (!execution) denied("Execution");
    requireOwner(execution.userId, args.userId, "Execution");
    if (execution.status !== "waiting_approval") return { claimed: false };
    await ctx.db.patch(args.executionId, { status: "running" });
    return { claimed: true };
  },
});

export const addStep = internalMutation({
  args: {
    userId: v.string(),
    executionId: v.id("executions"),
    order: v.number(),
    type: v.string(),
    name: v.string(),
    status: v.string(),
    input: v.optional(v.any()),
    output: v.optional(v.any()),
    toolCall: v.optional(
      v.object({
        toolId: v.string(),
        toolName: v.string(),
        input: v.any(),
        output: v.any(),
        durationMs: v.optional(v.number()),
      }),
    ),
    duration: v.optional(v.number()),
    requiresApproval: v.boolean(),
    approved: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const execution = await ctx.db.get(args.executionId);
    if (!execution) denied("Execution");
    requireOwner(execution.userId, args.userId, "Execution");
    const { userId: _userId, ...step } = args;
    return await ctx.db.insert("executionSteps", { ...step, timestamp: Date.now() });
  },
});

export const patchStep = internalMutation({
  args: {
    userId: v.string(),
    stepId: v.id("executionSteps"),
    status: v.optional(v.string()),
    approved: v.optional(v.boolean()),
    output: v.optional(v.any()),
  },
  handler: async (ctx, args) => {
    const step = await ctx.db.get(args.stepId);
    if (!step) denied("Execution step");
    const execution = await ctx.db.get(step.executionId);
    if (!execution) denied("Execution");
    requireOwner(execution.userId, args.userId, "Execution step");
    const patch: Record<string, unknown> = {};
    if (args.status !== undefined) patch.status = args.status;
    if (args.approved !== undefined) patch.approved = args.approved;
    if (args.output !== undefined) patch.output = args.output;
    if (Object.keys(patch).length > 0) await ctx.db.patch(args.stepId, patch);
  },
});

export const createApproval = internalMutation({
  args: {
    userId: v.string(),
    executionId: v.id("executions"),
    stepOrder: v.number(),
    toolName: v.string(),
    reason: v.string(),
    toolInput: v.optional(v.any()),
  },
  handler: async (ctx, args) => {
    const execution = await ctx.db.get(args.executionId);
    if (!execution) denied("Execution");
    requireOwner(execution.userId, args.userId, "Execution");
    const now = Date.now();
    // A sessionless run pauses with exactly the same expiry contract as a
    // session run: the gate is never open indefinitely.
    const approvalId = await ctx.db.insert("approvals", {
      executionId: args.executionId,
      stepOrder: args.stepOrder,
      toolName: args.toolName,
      reason: args.reason,
      toolInput: args.toolInput,
      status: "pending",
      createdAt: now,
      expiresAt: approvalExpiresAt(now),
    });
    await ctx.db.patch(args.executionId, { pendingApprovalId: approvalId });
    return approvalId;
  },
});

/** Execution + trace, verified against the owner derived from the API key. */
export const getExecution = internalQuery({
  args: { userId: v.string(), executionId: v.id("executions") },
  handler: async (ctx, args) => {
    const execution = await ctx.db.get(args.executionId);
    if (!execution) return null;
    if (execution.userId !== args.userId) return null;
    const steps = await ctx.db
      .query("executionSteps")
      .withIndex("by_execution", (q) => q.eq("executionId", args.executionId))
      .order("asc")
      .collect();
    return { ...execution, steps };
  },
});

/** Internal helper for the deployment API: owner of a deployment. */
export const deploymentForOwner = internalQuery({
  args: { userId: v.string(), deploymentId: v.id("deployments") },
  handler: async (ctx, args) => {
    const deployment = await ctx.db.get(args.deploymentId);
    if (!deployment) return null;
    if (deployment.userId !== args.userId) return null;
    return deployment;
  },
});

export type EngineOwnerId = Id<"users">;
