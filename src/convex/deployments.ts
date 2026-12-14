import { v } from "convex/values";
import { internalMutation, mutation, query } from "./_generated/server";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { getAuthUserId } from "@convex-dev/auth/server";
import { isOwned, requireOwnedAgent, requireUserId } from "./authz";
import { compileSpecification } from "../lib/agent/compiler";
import { toSpecificationInput } from "../lib/agent/resolution";
import { loadLlmConfigFor, loadRegistryFor } from "./deploymentContext";
import {
  DEPLOYMENT_RUNTIME_VERSION,
  guideForView,
  loadPinnedVersion,
  siteBaseUrl,
} from "./deploymentView";
import type { Doc, Id } from "./_generated/dataModel";

/**
 * Deployments — interfaces around the existing engine.
 *
 * A deployment pins an IMMUTABLE agent version (`agentVersions` row) to an
 * environment and exposes it through the public execution API. It never holds a
 * copy of the runtime: runs go through the same Compiler → Registry → Runtime
 * path as the Test Lab, only with the pinned specification and the owner
 * identity coming from the deployment API key.
 *
 * Statuses: deployed | disabled | failed.
 */

export const DEPLOYMENT_ENVIRONMENTS = ["production", "staging", "development"] as const;

export function normalizeEnvironment(value: string | undefined): string {
  const candidate = (value ?? "production").trim().toLowerCase();
  return (DEPLOYMENT_ENVIRONMENTS as readonly string[]).includes(candidate)
    ? candidate
    : "production";
}

function endpointPathFor(deploymentId: string): string {
  return `/v1/deployments/${deploymentId}/run`;
}

/**
 * Recompute the agent's projected deployment status from its REAL deployments.
 *
 * "Live" is derived state: an agent is `deployed` only while at least one of its
 * deployments is active. Disabling, removing or failing the last deployment
 * drops it back to `approved`, so the dashboard, the filters and the counters
 * stay truthful instead of claiming "Live" for an agent nobody can reach.
 */
async function syncAgentDeployStatus(
  ctx: MutationCtx,
  agentId: Id<"agents">,
): Promise<void> {
  const agent = await ctx.db.get(agentId);
  if (!agent) return;
  const deployments = await ctx.db
    .query("deployments")
    .withIndex("by_agent", (q) => q.eq("agentId", agentId))
    .collect();
  const live = deployments.some((row) => row.status === "deployed");
  if (live) {
    if (agent.status !== "deployed") {
      await ctx.db.patch(agentId, { status: "deployed", updatedAt: Date.now() });
    }
    return;
  }
  if (agent.status === "deployed") {
    await ctx.db.patch(agentId, { status: "approved", updatedAt: Date.now() });
  }
}

function webhookPathFor(deploymentId: string): string {
  return `/v1/webhooks/${deploymentId}`;
}

type DbCtx = QueryCtx | MutationCtx;

/** Load a deployment the caller owns (null for foreign ids — never a leak). */
export async function loadOwnedDeployment(
  ctx: DbCtx,
  deploymentId: Id<"deployments">,
): Promise<Doc<"deployments"> | null> {
  const userId = await getAuthUserId(ctx);
  if (!userId) return null;
  const deployment = await ctx.db.get(deploymentId);
  if (!deployment || !isOwned(deployment.userId, userId)) return null;
  return deployment;
}

/**
 * Deploy (or re-pin) an environment to a specific agent version.
 *
 * The target version is validated through the real pipeline first: a version
 * that the runtime could not execute is refused with the structured error code
 * of the engine, so no deployment object is created for an unexecutable agent.
 */
export const deploy = mutation({
  args: {
    agentId: v.id("agents"),
    version: v.optional(v.number()),
    environment: v.optional(v.string()),
    name: v.optional(v.string()),
    mode: v.optional(v.union(v.literal("demo"), v.literal("live"))),
  },
  handler: async (ctx, args) => {
    const userId = await requireUserId(ctx);
    const agent = await requireOwnedAgent(ctx, args.agentId);
    const environment = normalizeEnvironment(args.environment);

    const versions = await ctx.db
      .query("agentVersions")
      .withIndex("by_agent", (q) => q.eq("agentId", args.agentId))
      .collect();
    const targetVersion = args.version ?? agent.version ?? 1;
    const pinned = versions.find((row) => row.version === targetVersion);
    if (!pinned) {
      throw new Error(`VERSION_NOT_FOUND:Agent version ${targetVersion} does not exist.`);
    }

    const registry = await loadRegistryFor(ctx);
    const llm = await loadLlmConfigFor(ctx, String(userId));
    const mode: "demo" | "live" = args.mode ?? llm.configuredMode;

    const compiled = compileSpecification(
      toSpecificationInput({
        ...(agent as unknown as Record<string, unknown>),
        specification: pinned.specification,
        version: pinned.version,
      }),
      { registry, liveMode: mode === "live" },
    );

    if (!compiled.ok || !compiled.config) {
      const code = compiled.errorCode ?? "SPEC_INVALID";
      const missing = compiled.requiredTools.filter((t) => t.blocking);
      const detail =
        missing.length > 0
          ? ` Required tools: ${missing
              .map((t) => `${t.toolName} (${t.toolId}: ${t.status})`)
              .join(", ")}.`
          : "";
      throw new Error(
        `${code}:v${pinned.version} cannot be deployed — ${compiled.errors.join(" ") || "the specification is not executable."}${detail}`,
      );
    }

    const now = Date.now();
    // ── Knowledge pin ──
    // The deployment is the moment an agent "goes live", so the documents that
    // are ready right now become the deployment's deterministic corpus. Adding,
    // deleting or re-uploading documents later never silently changes what the
    // deployed version retrieves (the operator re-deploys to move the pin).
    const readyDocuments = await ctx.db
      .query("knowledgeDocuments")
      .withIndex("by_agent", (q) => q.eq("agentId", args.agentId))
      .collect();
    const knowledgeDocumentIds = readyDocuments
      .filter((doc) => doc.status === "ready")
      .map((doc) => String(doc._id));
    const configuration = {
      model: compiled.config.model.name,
      provider: compiled.config.model.provider,
      permissionMode: compiled.config.permissions.mode,
      requiresApproval: compiled.config.permissions.requiresApproval,
      knowledgeSources: compiled.config.knowledge.length,
      workflowSteps: compiled.config.workflow.length,
      toolCount: compiled.config.tools.length,
      runtimeVersion: DEPLOYMENT_RUNTIME_VERSION,
      pinnedAt: pinned.createdAt,
    };
    const requiredTools = compiled.requiredTools.map((t) => ({
      toolId: t.toolId,
      toolName: t.toolName,
      status: t.status,
      autoEnabled: t.resolvedBy === "auto",
      requiredConfiguration: t.requiredConfiguration,
    }));

    const existing = (
      await ctx.db
        .query("deployments")
        .withIndex("by_agent", (q) => q.eq("agentId", args.agentId))
        .collect()
    ).find((row) => row.environment === environment);

    if (existing) {
      await ctx.db.patch(existing._id, {
        agentVersionId: pinned._id,
        agentVersion: pinned.version,
        name: args.name ?? existing.name,
        status: "deployed",
        mode,
        requiredTools,
        knowledgeDocumentIds,
        configuration,
        lastError: undefined,
        disabledAt: undefined,
        deployedAt: now,
        updatedAt: now,
      });
      await syncAgentDeployStatus(ctx, args.agentId);
      return {
        deploymentId: existing._id,
        created: false,
        environment,
        agentVersion: pinned.version,
        endpointPath: existing.endpointPath,
        webhookPath: existing.webhookPath,
        mode,
      };
    }

    const deploymentId = await ctx.db.insert("deployments", {
      userId: String(userId),
      agentId: args.agentId,
      agentVersionId: pinned._id,
      agentVersion: pinned.version,
      name: args.name ?? `${agent.name} — ${environment}`,
      environment,
      status: "deployed",
      mode,
      endpointPath: "",
      webhookPath: "",
      requiredTools,
      knowledgeDocumentIds,
      configuration,
      createdAt: now,
      deployedAt: now,
      updatedAt: now,
    });
    // The endpoint carries the deployment id, so it is written once the id exists.
    await ctx.db.patch(deploymentId, {
      endpointPath: endpointPathFor(deploymentId),
      webhookPath: webhookPathFor(deploymentId),
    });
    await syncAgentDeployStatus(ctx, args.agentId);

    return {
      deploymentId,
      created: true,
      environment,
      agentVersion: pinned.version,
      endpointPath: endpointPathFor(deploymentId),
      webhookPath: webhookPathFor(deploymentId),
      mode,
    };
  },
});

/** Re-deploy the currently pinned version (refresh readiness + clear errors). */
export const redeploy = mutation({
  args: { deploymentId: v.id("deployments") },
  handler: async (ctx, args) => {
    await requireUserId(ctx);
    const deployment = await loadOwnedDeployment(ctx, args.deploymentId);
    if (!deployment) throw new Error("NOT_FOUND:Deployment not found.");

    const registry = await loadRegistryFor(ctx);
    const llm = await loadLlmConfigFor(ctx, deployment.userId);
    const mode = deployment.mode;

    const versions = await ctx.db
      .query("agentVersions")
      .withIndex("by_agent", (q) => q.eq("agentId", deployment.agentId))
      .collect();
    const pinned = versions.find((row) => row.version === deployment.agentVersion);
    if (!pinned) throw new Error("VERSION_NOT_FOUND:The pinned agent version no longer exists.");

    const agent = await ctx.db.get(deployment.agentId);
    if (!agent) throw new Error("NOT_FOUND:Agent not found.");

    const compiled = compileSpecification(
      toSpecificationInput({
        ...(agent as unknown as Record<string, unknown>),
        specification: pinned.specification,
        version: pinned.version,
      }),
      { registry, liveMode: mode === "live" },
    );
    if (!compiled.ok || !compiled.config) {
      const code = compiled.errorCode ?? "SPEC_INVALID";
      await ctx.db.patch(deployment._id, {
        status: "failed",
        lastError: { code, message: compiled.errors.join(" ").slice(0, 500), at: Date.now() },
        updatedAt: Date.now(),
      });
      throw new Error(`${code}:${compiled.errors.join(" ") || "The pinned version is not executable."}`);
    }

    await ctx.db.patch(deployment._id, {
      status: "deployed",
      mode: llm.configuredMode === "live" && deployment.mode === "live" ? "live" : mode,
      requiredTools: compiled.requiredTools.map((t) => ({
        toolId: t.toolId,
        toolName: t.toolName,
        status: t.status,
        autoEnabled: t.resolvedBy === "auto",
        requiredConfiguration: t.requiredConfiguration,
      })),
      configuration: {
        model: compiled.config.model.name,
        provider: compiled.config.model.provider,
        permissionMode: compiled.config.permissions.mode,
        requiresApproval: compiled.config.permissions.requiresApproval,
        knowledgeSources: compiled.config.knowledge.length,
        workflowSteps: compiled.config.workflow.length,
        toolCount: compiled.config.tools.length,
        runtimeVersion: DEPLOYMENT_RUNTIME_VERSION,
        pinnedAt: pinned.createdAt,
      },
      lastError: undefined,
      disabledAt: undefined,
      deployedAt: Date.now(),
      updatedAt: Date.now(),
    });
    await syncAgentDeployStatus(ctx, deployment.agentId);

    return { deploymentId: deployment._id, status: "deployed" as const, agentVersion: pinned.version };
  },
});

/** Disable a deployment: the API refuses further runs until it is redeployed. */
export const disable = mutation({
  args: { deploymentId: v.id("deployments") },
  handler: async (ctx, args) => {
    await requireUserId(ctx);
    const deployment = await loadOwnedDeployment(ctx, args.deploymentId);
    if (!deployment) throw new Error("NOT_FOUND:Deployment not found.");
    await ctx.db.patch(deployment._id, {
      status: "disabled",
      disabledAt: Date.now(),
      updatedAt: Date.now(),
    });
    // A disabled deployment is not live: the agent's projected status follows.
    await syncAgentDeployStatus(ctx, deployment.agentId);
    return { deploymentId: deployment._id, status: "disabled" as const };
  },
});

/** Remove a deployment and its API keys (execution history is preserved). */
export const remove = mutation({
  args: { deploymentId: v.id("deployments") },
  handler: async (ctx, args) => {
    await requireUserId(ctx);
    const deployment = await loadOwnedDeployment(ctx, args.deploymentId);
    if (!deployment) throw new Error("NOT_FOUND:Deployment not found.");
    const keys = await ctx.db
      .query("apiKeys")
      .withIndex("by_deployment", (q) => q.eq("deploymentId", args.deploymentId))
      .collect();
    for (const key of keys) await ctx.db.delete(key._id);
    await ctx.db.delete(deployment._id);
    // No deployment row claiming "deployed" survives, and no API key of this
    // deployment can authenticate a run any more.
    await syncAgentDeployStatus(ctx, deployment.agentId);
  },
});

/** All deployments owned by the caller. */
export const list = query({
  args: {},
  handler: async (ctx) => {
    const userId = await requireUserId(ctx);
    const deployments = await ctx.db
      .query("deployments")
      .withIndex("by_user", (q) => q.eq("userId", String(userId)))
      .order("desc")
      .collect();
    const agents = await ctx.db
      .query("agents")
      .withIndex("by_user", (q) => q.eq("userId", String(userId)))
      .collect();
    const nameById = new Map(agents.map((a) => [String(a._id), a.name]));
    return deployments.map((d) => ({
      ...d,
      agentName: nameById.get(String(d.agentId)) ?? "Agent",
    }));
  },
});

/** Deployments of one agent. */
export const listByAgent = query({
  args: { agentId: v.id("agents") },
  handler: async (ctx, args) => {
    await requireOwnedAgent(ctx, args.agentId);
    return await ctx.db
      .query("deployments")
      .withIndex("by_agent", (q) => q.eq("agentId", args.agentId))
      .order("desc")
      .collect();
  },
});

/** One deployment with its pinned version, readiness and recent executions. */
export const get = query({
  args: { deploymentId: v.id("deployments") },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const deployment = await ctx.db.get(args.deploymentId);
    if (!deployment || !isOwned(deployment.userId, userId)) return null;

    const agent = await ctx.db.get(deployment.agentId);
    if (!agent) return null;

    const view = await loadPinnedVersion(ctx, {
      userId: String(userId),
      agent,
      version: deployment.agentVersion,
      modeOverride: deployment.mode,
    });

    const executions = await ctx.db
      .query("executions")
      .withIndex("by_deployment", (q) => q.eq("deploymentId", deployment._id))
      .order("desc")
      .take(5);

    return {
      deployment,
      agent: {
        _id: agent._id,
        name: agent.name,
        status: agent.status,
        version: agent.version,
      },
      pinned: {
        version: deployment.agentVersion,
        versionId: deployment.agentVersionId,
        isCurrent: deployment.agentVersion === (agent.version ?? 1),
        drift: (agent.version ?? 1) - deployment.agentVersion,
      },
      endpointPath: deployment.endpointPath,
      webhookPath: deployment.webhookPath,
      baseUrl: siteBaseUrl(),
      requiredTools: view.toolRequirements,
      requirements: view.requirements,
      readiness: view.readiness,
      compiled: { ok: view.compiled.ok, errorCode: view.compiled.errorCode ?? null },
      recentExecutions: executions.map((e) => ({
        _id: e._id,
        status: e.status,
        mode: e.mode,
        origin: e.origin ?? "test-lab",
        agentVersion: e.agentVersion,
        startedAt: e.startedAt,
        completedAt: e.completedAt ?? null,
        error: e.error ?? null,
      })),
    };
  },
});

/** The Agent Guide for a deployment (generated from the pinned version). */
export const documentation = query({
  args: { deploymentId: v.id("deployments") },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const deployment = await ctx.db.get(args.deploymentId);
    if (!deployment || !isOwned(deployment.userId, userId)) return null;
    const agent = await ctx.db.get(deployment.agentId);
    if (!agent) return null;

    const view = await loadPinnedVersion(ctx, {
      userId: String(userId),
      agent,
      version: deployment.agentVersion,
      modeOverride: deployment.mode,
    });

    return guideForView(view, {
      deployment: {
        deploymentId: String(deployment._id),
        environment: deployment.environment,
        status: deployment.status,
        mode: deployment.mode,
        agentVersion: deployment.agentVersion,
        endpointPath: deployment.endpointPath,
        webhookPath: deployment.webhookPath,
      },
      generatedAt: new Date(deployment.deployedAt).toISOString(),
    });
  },
});

/** Readiness of a specific agent version, before deploying it. */
export const preflight = query({
  args: { agentId: v.id("agents"), version: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const agent = await ctx.db.get(args.agentId);
    if (!agent || !isOwned(agent.userId, userId)) return null;

    const view = await loadPinnedVersion(ctx, {
      userId: String(userId),
      agent,
      version: args.version,
    });
    const deployments = await ctx.db
      .query("deployments")
      .withIndex("by_agent", (q) => q.eq("agentId", args.agentId))
      .collect();

    return {
      version: view.version,
      mode: view.mode,
      ok: view.compiled.ok,
      errorCode: view.compiled.errorCode ?? null,
      errors: view.compiled.errors,
      requiredTools: view.toolRequirements,
      autoEnabled: view.compiled.resolution.autoEnabled,
      requirements: view.requirements,
      readiness: view.readiness,
      environments: deployments.map((d) => ({
        environment: d.environment,
        status: d.status,
        agentVersion: d.agentVersion,
        deploymentId: d._id,
      })),
      canDeploy: view.compiled.ok,
    };
  },
});

/** Record a configuration-level failure on a deployment (internal only). */
export const recordRunFailure = internalMutation({
  args: {
    deploymentId: v.id("deployments"),
    code: v.string(),
    message: v.string(),
    /** A configuration failure makes the deployment itself unexecutable. */
    fatal: v.boolean(),
  },
  handler: async (ctx, args) => {
    const deployment = await ctx.db.get(args.deploymentId);
    if (!deployment) return;
    await ctx.db.patch(args.deploymentId, {
      status: args.fatal ? "failed" : deployment.status,
      lastError: { code: args.code, message: args.message.slice(0, 500), at: Date.now() },
      updatedAt: Date.now(),
    });
    if (args.fatal) await syncAgentDeployStatus(ctx, deployment.agentId);
  },
});
