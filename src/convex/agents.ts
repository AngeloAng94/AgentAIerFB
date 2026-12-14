import { v } from "convex/values";
import { query, mutation } from "./_generated/server";
import type { MutationCtx } from "./_generated/server";
import { getAuthUserId } from "@convex-dev/auth/server";
import { isOwned, requireOwnedAgent, requireUserId } from "./authz";
import { toSpecificationInput } from "../lib/agent/resolution";
import { AGENT_STATUS, agentStatusValidator } from "./schema";
import type { Doc } from "./_generated/dataModel";

/**
 * Agents — every entry point is scoped to the authenticated user.
 * `userId` is never accepted from the client.
 *
 * ── Canonical specification (one source of truth) ────────────────────────────
 * The `specification` column is the canonical AgentSpecification. The top-level
 * columns (`name`, `instructions`, `goal`, `toolIds`, …, and `version`) are a
 * projection of it, kept in sync so the list UI and the legacy shapes keep
 * working. An edit is written INTO the specification and mirrored — never into a
 * top-level field the runtime, the compiler or a deployment would ignore.
 */

/**
 * The canonical specification of a stored agent document, normalized so every
 * persisted shape (embedded spec, or an older document that only carried
 * `toolIds`) resolves to the same compilable specification.
 *
 * Storage-internal fields never belong in the specification, so they are
 * stripped before it is written back.
 */
function canonicalSpecification(doc: Record<string, unknown>): Record<string, unknown> {
  const normalized = toSpecificationInput(doc) as unknown as Record<string, unknown>;
  const {
    _id: _ignoredId,
    _creationTime: _ignoredCreationTime,
    userId: _ignoredUserId,
    createdAt: _ignoredCreatedAt,
    updatedAt: _ignoredUpdatedAt,
    ...spec
  } = normalized;
  return spec;
}

/**
 * An agent may only be marked `deployed` when a REAL deployment is active.
 * A client cannot fake "Live" — the state is derived from `deployments`.
 */
async function assertStatusAllowed(
  ctx: MutationCtx,
  agent: Doc<"agents">,
  status: string,
): Promise<void> {
  if (status !== AGENT_STATUS.DEPLOYED) return;
  const deployments = await ctx.db
    .query("deployments")
    .withIndex("by_agent", (q) => q.eq("agentId", agent._id))
    .collect();
  if (!deployments.some((row) => row.status === "deployed")) {
    throw new Error(
      'VALIDATION_ERROR:An agent cannot be marked "deployed" without an active deployment. Deploy a version first.',
    );
  }
}

/** List all agents owned by the authenticated user. */
export const list = query({
  args: {},
  handler: async (ctx) => {
    const userId = await requireUserId(ctx);
    return await ctx.db
      .query("agents")
      .withIndex("by_user", (q) => q.eq("userId", String(userId)))
      .order("desc")
      .collect();
  },
});

/**
 * Get a single agent by ID.
 * Returns null when the agent does not exist OR belongs to another user, so
 * foreign IDs cannot be probed.
 */
export const get = query({
  args: { agentId: v.id("agents") },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const agent = await ctx.db.get(args.agentId);
    if (!agent || !isOwned(agent.userId, userId)) return null;
    return agent;
  },
});

/** Create a new agent from a canonical AgentSpecification. */
export const create = mutation({
  args: {
    name: v.string(),
    description: v.optional(v.string()),
    goal: v.string(),
    role: v.optional(v.string()),
    instructions: v.optional(v.string()),
    domain: v.optional(v.string()),
    specification: v.optional(v.any()),
    model: v.optional(
      v.object({
        provider: v.string(),
        name: v.string(),
        temperature: v.optional(v.number()),
        maxTokens: v.optional(v.number()),
      }),
    ),
    toolIds: v.array(v.string()),
    knowledge: v.array(
      v.object({
        id: v.string(),
        name: v.string(),
        type: v.string(),
        description: v.optional(v.string()),
      }),
    ),
    memory: v.optional(
      v.object({
        type: v.string(),
        description: v.optional(v.string()),
      }),
    ),
    workflow: v.array(
      v.object({
        id: v.string(),
        type: v.string(),
        name: v.string(),
        description: v.optional(v.string()),
        toolId: v.optional(v.string()),
      }),
    ),
    triggers: v.array(
      v.object({
        type: v.string(),
        config: v.optional(v.string()),
      }),
    ),
    output: v.optional(
      v.object({
        format: v.string(),
        description: v.optional(v.string()),
      }),
    ),
    permissions: v.object({
      mode: v.string(),
      requiresApproval: v.array(v.string()),
    }),
    guardrails: v.array(v.string()),
    approvalRules: v.array(v.string()),
    // The legitimate status union only: an arbitrary string is rejected by the
    // argument validator, and "deployed" still requires a real deployment.
    status: agentStatusValidator,
  },
  handler: async (ctx, args) => {
    // Owner comes from the session, never from the payload.
    const userId = await requireUserId(ctx);
    const now = Date.now();
    const agentId = await ctx.db.insert("agents", {
      ...args,
      userId: String(userId),
      status: args.status,
      permissions: {
        mode: args.permissions.mode as
          | "read-only"
          | "read-create"
          | "read-modify"
          | "full-access",
        requiresApproval: args.permissions.requiresApproval,
      },
      version: 1,
      createdAt: now,
      updatedAt: now,
    });

    // A brand new agent cannot be live: refuse a forged "deployed" status.
    const agent = await ctx.db.get(agentId);
    if (agent && agent.status === AGENT_STATUS.DEPLOYED) {
      await assertStatusAllowed(ctx, agent, agent.status);
    }

    // Snapshot v1
    if (agent) {
      await ctx.db.insert("agentVersions", {
        agentId,
        version: 1,
        specification: agent.specification ?? agent,
        note: "Initial version",
        createdAt: now,
      });
    }
    return agentId;
  },
});

/**
 * Update the canonical specification of an agent (name / instructions) and/or
 * its status.
 *
 * An edit to the DEFINITION (name or instructions) is a new immutable revision:
 * the canonical specification changes, so the version the runtime, the validator
 * and deployments compile changes with it, and the new revision is snapshotted.
 * Historical versions are never rewritten, and an existing execution stays
 * pinned to the version it started with.
 *
 * A status-only change never touches the specification or the version.
 */
export const update = mutation({
  args: {
    agentId: v.id("agents"),
    name: v.optional(v.string()),
    instructions: v.optional(v.string()),
    status: v.optional(agentStatusValidator),
  },
  handler: async (ctx, args) => {
    const existing = await requireOwnedAgent(ctx, args.agentId);
    const now = Date.now();
    const patch: Record<string, unknown> = { updatedAt: now };

    if (args.status !== undefined) {
      await assertStatusAllowed(ctx, existing, args.status);
      patch.status = args.status;
    }

    const nameChanged = args.name !== undefined && args.name !== String(existing.name);
    const instructionsChanged =
      args.instructions !== undefined && args.instructions !== String(existing.instructions ?? "");
    const needsCanonicalSpec = !existing.specification;

    let newVersion: number | null = null;
    if (nameChanged || instructionsChanged || needsCanonicalSpec) {
      // Canonical spec first: the edit lands in the source of truth, then the
      // projected top-level columns are refreshed from it.
      const spec = canonicalSpecification(existing as unknown as Record<string, unknown>);
      if (args.name !== undefined) spec.name = args.name;
      if (args.instructions !== undefined) spec.instructions = args.instructions;

      if (nameChanged || instructionsChanged) {
        newVersion = (existing.version ?? 1) + 1;
        spec.version = newVersion;
        patch.version = newVersion;
      }

      patch.specification = spec;
      patch.name = String(spec.name ?? existing.name);
      patch.instructions = String(spec.instructions ?? existing.instructions ?? "");
    }

    await ctx.db.patch(existing._id, patch);

    if (newVersion !== null) {
      const changes = [
        nameChanged ? "name" : null,
        instructionsChanged ? "instructions" : null,
      ].filter(Boolean);
      await ctx.db.insert("agentVersions", {
        agentId: existing._id,
        version: newVersion,
        specification: patch.specification as never,
        note: `Edited ${changes.join(" and ") || "specification"}`,
        createdAt: now,
      });
    }

    return { version: newVersion ?? (existing.version ?? 1) };
  },
});

/**
 * Update an agent from a full specification, bumping the version and
 * snapshotting it. Historical executions keep their recorded version (never
 * rewritten).
 */
export const updateWithVersion = mutation({
  args: {
    agentId: v.id("agents"),
    specification: v.any(),
    note: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const existing = await requireOwnedAgent(ctx, args.agentId);

    const spec = args.specification as Record<string, unknown>;
    const newVersion = (existing.version ?? 1) + 1;
    const specWithVersion = { ...spec, version: newVersion };

    await ctx.db.patch(args.agentId, {
      name: String(spec.name || existing.name),
      description: spec.description ? String(spec.description) : existing.description,
      goal: String(spec.goal || existing.goal),
      role: spec.role ? String(spec.role) : existing.role,
      instructions: spec.instructions ? String(spec.instructions) : existing.instructions,
      domain: spec.domain ? String(spec.domain) : existing.domain,
      specification: specWithVersion,
      model: (spec.model as never) || existing.model,
      toolIds: Array.isArray(spec.tools)
        ? (spec.tools as Array<{ toolId: string }>).map((t) => t.toolId)
        : existing.toolIds,
      knowledge: (spec.knowledge as never) || existing.knowledge,
      memory: (spec.memory as never) || existing.memory,
      workflow: (spec.workflow as never) || existing.workflow,
      triggers: (spec.triggers as never) || existing.triggers,
      output: (spec.output as never) || existing.output,
      permissions:
        (spec.permissions as {
          mode: "read-only" | "read-create" | "read-modify" | "full-access";
          requiresApproval: string[];
        }) || existing.permissions,
      guardrails: Array.isArray(spec.guardrails) ? (spec.guardrails as string[]) : existing.guardrails,
      version: newVersion,
      updatedAt: Date.now(),
    });

    await ctx.db.insert("agentVersions", {
      agentId: args.agentId,
      version: newVersion,
      specification: specWithVersion,
      note: args.note || `Updated to v${newVersion}`,
      createdAt: Date.now(),
    });

    return newVersion;
  },
});

/**
 * Delete an agent and every resource that exists only because of it.
 *
 * ── Lifecycle policy: DELETE-WITH-AGENT (documented, single policy) ──────────
 * Retaining a subset of the agent's resources with foreign keys that point at a
 * row that no longer exists is what made the UI crash and kept schedules/keys
 * alive for a deleted agent. Deleting the agent therefore deletes:
 *   • deployments — and their API keys, so no credential survives to
 *     authenticate a run and no endpoint row claims "deployed";
 *   • schedules — freeing the account's schedule quota and preventing any
 *     future cron run for the deleted agent;
 *   • knowledge documents and their chunks;
 *   • evaluation cases;
 *   • execution history (steps, approvals and their notification rows).
 *
 * Historical executions are NOT retained detached: an execution without its
 * agent/versions is unreachable and unusable, and the product has no stated
 * retention policy that requires keeping them.
 *
 * IDEMPOTENT: deleting an already-deleted agent is a safe no-op. A foreign id
 * still answers NOT_FOUND, so ids cannot be enumerated.
 */
export const remove = mutation({
  args: { agentId: v.id("agents") },
  handler: async (ctx, args) => {
    const userId = await requireUserId(ctx);
    const agent = await ctx.db.get(args.agentId);
    // Idempotency: a second call (double click, stale tab) is a stable no-op.
    if (!agent) return { deleted: false, alreadyDeleted: true };
    if (!isOwned(agent.userId, userId)) throw new Error("NOT_FOUND:Agent not found.");

    // ── Deployments (+ API keys) ──
    const deployments = await ctx.db
      .query("deployments")
      .withIndex("by_agent", (q) => q.eq("agentId", agent._id))
      .collect();
    for (const deployment of deployments) {
      const keys = await ctx.db
        .query("apiKeys")
        .withIndex("by_deployment", (q) => q.eq("deploymentId", deployment._id))
        .collect();
      for (const key of keys) await ctx.db.delete(key._id);
      await ctx.db.delete(deployment._id);
    }

    // ── Schedules (free the quota, stop any future run) ──
    const schedules = await ctx.db
      .query("schedules")
      .withIndex("by_agent", (q) => q.eq("agentId", agent._id))
      .collect();
    for (const schedule of schedules) await ctx.db.delete(schedule._id);

    // ── Knowledge documents + chunks ──
    const documents = await ctx.db
      .query("knowledgeDocuments")
      .withIndex("by_agent", (q) => q.eq("agentId", agent._id))
      .collect();
    for (const document of documents) {
      const chunks = await ctx.db
        .query("knowledgeChunks")
        .withIndex("by_document", (q) => q.eq("documentId", document._id))
        .collect();
      for (const chunk of chunks) await ctx.db.delete(chunk._id);
      await ctx.db.delete(document._id);
    }

    // ── Evaluations ──
    const evaluations = await ctx.db
      .query("evaluations")
      .withIndex("by_agent", (q) => q.eq("agentId", agent._id))
      .collect();
    for (const evaluation of evaluations) await ctx.db.delete(evaluation._id);

    // ── Executions (+ steps, approvals, notifications) ──
    const executions = await ctx.db
      .query("executions")
      .withIndex("by_agent", (q) => q.eq("agentId", agent._id))
      .collect();
    for (const execution of executions) {
      const notifications = await ctx.db
        .query("approvalNotifications")
        .withIndex("by_execution", (q) => q.eq("executionId", execution._id))
        .collect();
      for (const notification of notifications) await ctx.db.delete(notification._id);
      const approvals = await ctx.db
        .query("approvals")
        .withIndex("by_execution", (q) => q.eq("executionId", execution._id))
        .collect();
      for (const approval of approvals) await ctx.db.delete(approval._id);
      const steps = await ctx.db
        .query("executionSteps")
        .withIndex("by_execution", (q) => q.eq("executionId", execution._id))
        .collect();
      for (const step of steps) await ctx.db.delete(step._id);
      await ctx.db.delete(execution._id);
    }

    // ── Versions + the agent itself ──
    const versions = await ctx.db
      .query("agentVersions")
      .withIndex("by_agent", (q) => q.eq("agentId", agent._id))
      .collect();
    for (const versionRow of versions) await ctx.db.delete(versionRow._id);

    await ctx.db.delete(agent._id);
    return { deleted: true, alreadyDeleted: false };
  },
});

/** List version snapshots for an agent. */
export const listVersions = query({
  args: { agentId: v.id("agents") },
  handler: async (ctx, args) => {
    await requireOwnedAgent(ctx, args.agentId);
    return await ctx.db
      .query("agentVersions")
      .withIndex("by_agent", (q) => q.eq("agentId", args.agentId))
      .order("desc")
      .collect();
  },
});

/** Restore a specific version as a new version snapshot. */
export const restoreVersion = mutation({
  args: { agentId: v.id("agents"), version: v.number() },
  handler: async (ctx, args) => {
    const existing = await requireOwnedAgent(ctx, args.agentId);

    const versions = await ctx.db
      .query("agentVersions")
      .withIndex("by_agent", (q) => q.eq("agentId", args.agentId))
      .collect();
    const target = versions.find((vRow) => vRow.version === args.version);
    if (!target) throw new Error(`Version ${args.version} not found.`);

    const spec = target.specification as Record<string, unknown>;
    const newVersion = (existing.version ?? 1) + 1;
    const specWithVersion = { ...spec, version: newVersion };

    await ctx.db.patch(args.agentId, {
      name: String(spec.name || existing.name),
      instructions: spec.instructions ? String(spec.instructions) : existing.instructions,
      goal: String(spec.goal || existing.goal),
      specification: specWithVersion,
      toolIds: Array.isArray(spec.tools)
        ? (spec.tools as Array<{ toolId: string }>).map((t) => t.toolId)
        : existing.toolIds,
      version: newVersion,
      updatedAt: Date.now(),
    });

    await ctx.db.insert("agentVersions", {
      agentId: args.agentId,
      version: newVersion,
      specification: specWithVersion,
      note: `Restored from v${args.version}`,
      createdAt: Date.now(),
    });
    return newVersion;
  },
});
