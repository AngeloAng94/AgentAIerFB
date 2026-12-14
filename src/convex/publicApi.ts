import { v } from "convex/values";
import { action } from "./_generated/server";
import type { ActionCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { API_KEY_SCOPE, hashApiKey, isWellFormedApiKey } from "../lib/agent/apiKey";
import {
  MAX_API_RUNS_PER_OWNER_PER_MINUTE,
  MAX_RUNS_PER_OWNER_PER_HOUR,
} from "../lib/agent/schedulerPolicy";
import { rateLimitMessage } from "./rateLimits";

/**
 * Public deployment API — the external face of the SAME runtime.
 *
 *   POST /v1/deployments/{deploymentId}/run   → run
 *   GET  /v1/executions/{executionId}         → executionStatus
 *   POST /v1/webhooks/{deploymentId}          → webhook
 *
 * These actions are the real implementation; `http.ts` only parses the request
 * and serializes the answer. Authentication is a deployment-scoped API key whose
 * SHA-256 hash is looked up in the `apiKeys` table (never a client-supplied
 * userId), and every run goes through `runtime.runForDeployment` → the existing
 * Compiler / Tool Registry / Runtime / Approvals, with the PINNED agent version.
 */

interface AuthorizedCall {
  ownerId: string;
  deployment: Doc<"deployments">;
  apiKeyId: Id<"apiKeys">;
}

function fail(code: string, message: string): never {
  throw new Error(`${code}:${message}`);
}

/** Resolve an API key to its deployment, or fail with a specific code. */
async function authorize(ctx: ActionCtx, apiKey: string): Promise<AuthorizedCall> {
  if (!apiKey || !isWellFormedApiKey(apiKey)) {
    fail("API_KEY_INVALID", "A valid deployment API key is required (Authorization: Bearer <key>).");
  }
  const key = await ctx.runQuery(internal.apiKeys.findByHash, {
    keyHash: hashApiKey(apiKey),
  });
  if (!key) fail("API_KEY_INVALID", "The API key is not valid.");
  if (key.revokedAt) fail("API_KEY_REVOKED", "This API key has been revoked.");
  if (key.scope !== API_KEY_SCOPE) {
    fail("API_KEY_SCOPE_INVALID", "This key is not scoped to deployment execution.");
  }

  const deployment = await ctx.runQuery(internal.enginePersistence.deploymentForOwner, {
    userId: key.userId,
    deploymentId: key.deploymentId,
  });
  if (!deployment) fail("DEPLOYMENT_NOT_FOUND", "The deployment does not exist.");
  if (deployment.status === "disabled") {
    fail("DEPLOYMENT_DISABLED", "This deployment is disabled. Redeploy it to accept calls.");
  }

  await ctx.runMutation(internal.apiKeys.touch, { apiKeyId: key._id });

  return { ownerId: key.userId, deployment, apiKeyId: key._id };
}

/** Accept `"text"`, `{ message }`, `{ input: … }` or any JSON object. */
function normalizeInput(input: unknown): string {
  if (typeof input === "string") return input.trim();
  if (input && typeof input === "object") {
    const obj = input as Record<string, unknown>;
    for (const field of ["message", "prompt", "task", "text", "input"]) {
      const value = obj[field];
      if (typeof value === "string" && value.trim() !== "") return value.trim();
    }
    return JSON.stringify(obj);
  }
  return "";
}

function normalizeMetadata(metadata: unknown): string | undefined {
  if (metadata === undefined || metadata === null) return undefined;
  if (typeof metadata === "string") return metadata.slice(0, 2000);
  try {
    return JSON.stringify(metadata).slice(0, 2000);
  } catch {
    return undefined;
  }
}

export interface PublicRunResult {
  executionId: Id<"executions"> | null;
  deploymentId: Id<"deployments">;
  agentId: Id<"agents">;
  agentVersionId: Id<"agentVersions"> | null;
  agentVersion: number;
  status: "completed" | "waiting_approval" | "failed";
  mode: "demo" | "live";
  output: string | null;
  error: { code: string; message: string } | null;
  usedTools: string[];
  environment: string;
}

async function dispatch(
  ctx: ActionCtx,
  auth: AuthorizedCall,
  options: {
    input: unknown;
    metadata?: unknown;
    origin: "api" | "webhook";
  },
): Promise<PublicRunResult> {
  const input = normalizeInput(options.input);
  if (input === "") {
    fail("INPUT_REQUIRED", "Provide an `input` (text or `{ message: … }`).");
  }

  // ── Usage guard (minimal V1, no billing) ──
  // The external API is the cheapest way to burn a real provider budget, so the
  // key's OWNER pays for it in the same quota as their in-product runs: a short
  // burst window on the deployment API and the shared per-owner hourly budget.
  // Exceeding either is an explicit coded refusal (HTTP 429), never a silent
  // degradation — and it happens BEFORE any execution record is created.
  for (const limit of [
    { key: `api-runs:${auth.ownerId}`, limit: MAX_API_RUNS_PER_OWNER_PER_MINUTE, windowMs: 60 * 1000, name: "deployment API runs per minute" },
    { key: `runs-hourly:${auth.ownerId}`, limit: MAX_RUNS_PER_OWNER_PER_HOUR, windowMs: 60 * 60 * 1000, name: "executions per hour" },
  ]) {
    const decision = (await ctx.runMutation(internal.rateLimits.consumeInternal, {
      key: limit.key,
      limit: limit.limit,
      windowMs: limit.windowMs,
    })) as { allowed: boolean; used: number; limit: number; retryAfterMs: number };
    if (!decision.allowed) throw new Error(rateLimitMessage(limit.name, decision));
  }

  const outcome = await ctx.runAction(internal.runtime.runForDeployment, {
    // Note: the id is the deployment's own id, so the pinned version and mode
    // can never be swapped by the caller.
    deploymentId: auth.deployment._id,
    agentId: auth.deployment.agentId,
    agentVersion: auth.deployment.agentVersion,
    ownerId: auth.ownerId,
    mode: auth.deployment.mode,
    input,
    origin: options.origin,
    metadata: normalizeMetadata(options.metadata),
    // Knowledge is PINNED at deploy time: the run retrieves the corpus the
    // deployment was published with, not whatever the agent knows today.
    knowledgeDocumentIds: auth.deployment.knowledgeDocumentIds,
  });

  const agentVersionId: Id<"agentVersions"> | null = await ctx.runQuery(
    internal.enginePersistence.agentVersionId,
    {
      agentId: auth.deployment.agentId,
      version: auth.deployment.agentVersion,
    },
  );

  return {
    executionId: outcome.executionId,
    deploymentId: auth.deployment._id,
    agentId: auth.deployment.agentId,
    agentVersionId,
    agentVersion: outcome.agentVersion,
    status: outcome.status,
    mode: outcome.mode,
    output: outcome.output,
    error: outcome.error,
    usedTools: outcome.usedTools,
    environment: auth.deployment.environment,
  };
}

/** POST /v1/deployments/{deploymentId}/run */
export const run = action({
  args: {
    apiKey: v.string(),
    deploymentId: v.id("deployments"),
    input: v.any(),
    metadata: v.optional(v.any()),
  },
  handler: async (ctx, args): Promise<PublicRunResult> => {
    const auth = await authorize(ctx, args.apiKey);
    if (String(auth.deployment._id) !== String(args.deploymentId)) {
      fail("API_KEY_SCOPE_INVALID", "This API key is scoped to another deployment.");
    }
    return await dispatch(ctx, auth, {
      input: args.input,
      metadata: args.metadata,
      origin: "api",
    });
  },
});

/** POST /v1/webhooks/{deploymentId} — same runtime, approval gates preserved. */
export const webhook = action({
  args: {
    apiKey: v.string(),
    deploymentId: v.id("deployments"),
    payload: v.any(),
  },
  handler: async (ctx, args): Promise<PublicRunResult> => {
    const auth = await authorize(ctx, args.apiKey);
    if (String(auth.deployment._id) !== String(args.deploymentId)) {
      fail("API_KEY_SCOPE_INVALID", "This API key is scoped to another deployment.");
    }
    return await dispatch(ctx, auth, {
      input: args.payload,
      metadata: args.payload,
      origin: "webhook",
    });
  },
});

/** GET /v1/executions/{executionId} */
export const executionStatus = action({
  args: { apiKey: v.string(), executionId: v.id("executions") },
  handler: async (ctx, args): Promise<Record<string, unknown>> => {
    const auth = await authorize(ctx, args.apiKey);

    const execution = (await ctx.runQuery(internal.enginePersistence.getExecution, {
      userId: auth.ownerId,
      executionId: args.executionId,
    })) as (Record<string, unknown> & { _id: Id<"executions"> }) | null;

    // Ownership AND deployment scope: a key can never observe another
    // deployment's (or another user's) execution.
    if (!execution) fail("EXECUTION_NOT_FOUND", "Execution not found.");
    if (String(execution.deploymentId ?? "") !== String(auth.deployment._id)) {
      fail("EXECUTION_NOT_FOUND", "Execution not found.");
    }

    const agentVersion = Number(execution.agentVersion ?? auth.deployment.agentVersion);
    const agentVersionId: Id<"agentVersions"> | null = await ctx.runQuery(
      internal.enginePersistence.agentVersionId,
      {
        agentId: execution.agentId as Id<"agents">,
        version: agentVersion,
      },
    );

    return {
      executionId: execution._id,
      deploymentId: auth.deployment._id,
      agentId: execution.agentId,
      agentVersionId,
      agentVersion,
      status: execution.status,
      mode: execution.mode,
      origin: execution.origin ?? "api",
      metadata: execution.metadata ?? null,
      startedAt: execution.startedAt,
      completedAt: execution.completedAt ?? null,
      duration: execution.duration ?? null,
      output: execution.output ?? null,
      error: execution.error ?? null,
      approval: execution.pendingApprovalId
        ? {
            required: true,
            status: "pending",
            raiseInProduct: "AgentAIer → execution approvals",
          }
        : null,
    };
  },
});
