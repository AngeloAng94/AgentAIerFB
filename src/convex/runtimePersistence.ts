import type { ActionCtx } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { api, internal } from "./_generated/api";
import { resolveOwnerConfig, type VaultRow } from "./secretVault";
import { SECRET_LLM_API_KEY } from "./secretNames";
import type { LLMConfig } from "./llmConfig";
import { loadEffectiveConfig } from "./runtimeContext";

/**
 * Run persistence — the two gateways the ONE runtime writes through.
 *
 *   • sessionPersistence — a signed-in caller (Test Lab / Agent Studio). The
 *     owner comes from the Convex Auth session for every write.
 *   • ownerPersistence — a caller with NO session (deployment API, webhook,
 *     scheduler). The owner was already resolved server-side (verified API key
 *     or the schedule's own owner) and every internal function re-checks it.
 *
 * Only the identity source and the persistence target differ; the loop,
 * validation, permissions, approvals and executors are identical.
 */

export interface CreateExecutionArgs {
  agentId: Id<"agents">;
  agentVersion: number;
  input: string;
  mode: "demo" | "live";
  deploymentId?: Id<"deployments">;
  origin?: "test-lab" | "api" | "webhook" | "schedule";
  metadata?: string;
}

export interface CompleteExecutionArgs {
  executionId: Id<"executions">;
  status: "completed" | "failed" | "waiting_approval" | "cancelled";
  output?: string;
  error?: { code: string; message: string };
  duration?: number;
  tokenUsage?: { prompt: number; completion: number; total: number };
  /** Compiled tool ids actually used by the run (pinning/trace proof). */
  toolIdsUsed?: string[];
}

export interface AddStepArgs {
  executionId: Id<"executions">;
  order: number;
  type: string;
  name: string;
  status: string;
  input?: unknown;
  output?: unknown;
  toolCall?: {
    toolId: string;
    toolName: string;
    input: unknown;
    output: unknown;
    durationMs?: number;
  };
  requiresApproval: boolean;
}

export interface CreateApprovalArgs {
  executionId: Id<"executions">;
  stepOrder: number;
  toolName: string;
  reason: string;
  toolInput?: unknown;
}

export interface RunPersistence {
  loadConfig: () => Promise<LLMConfig>;
  /**
   * The run's PINNED knowledge corpus (ready document ids), when the caller has
   * one. A deployment pins its documents at publish time; a session/schedule run
   * has no pin and keeps the live corpus. Absent = live corpus.
   */
  loadKnowledgePin?: () => Promise<string[] | undefined>;
  /**
   * Load the agent to compile. When `version` is given the PINNED immutable
   * snapshot is used instead of whatever the agent currently points at — a
   * resume, a schedule and a deployment run must never silently move to a newer
   * version of the agent than the one they were pinned to.
   */
  getAgent: (
    agentId: Id<"agents">,
    version?: number,
  ) => Promise<Record<string, unknown> | null>;
  createExecution: (args: CreateExecutionArgs) => Promise<Id<"executions">>;
  completeExecution: (args: CompleteExecutionArgs) => Promise<void>;
  /**
   * Has the server-side execution record been cancelled?
   * Checked before every model call, every tool execution and every
   * consequential side effect so an observed cancellation really stops the run.
   */
  isCancelled?: (executionId: Id<"executions">) => Promise<boolean>;
  addStep: (args: AddStepArgs) => Promise<unknown>;
  /** Returns the persisted approval id, or undefined when it could not be stored. */
  createApproval: (args: CreateApprovalArgs) => Promise<Id<"approvals"> | undefined>;
  /**
   * Persist (or clear) the resumable run state at an approval gate.
   * Without it a resume could only execute the tool in isolation; with it the
   * SAME agent loop continues from where it paused.
   */
  savePendingState?: (
    executionId: Id<"executions">,
    pendingState: Record<string, unknown> | undefined,
  ) => Promise<void>;
  /**
   * Real scheduling for the scheduler tool (Live Mode): both a session caller
   * (session-scoped mutation) and a sessionless caller (the internal gateway
   * re-checks the owner) persist a REAL schedule the cron will fire. Absent only
   * in Demo Mode, where the executor's labelled mock is the honest answer.
   */
  createSchedule?: (input: {
    agentId: Id<"agents">;
    schedule: string;
    task: string;
    mode: "demo" | "live";
    origin?: string;
  }) => Promise<{ scheduleId: string; nextRunAt: number }>;
}

/**
 * Session-backed persistence for the signed-in caller (Test Lab / Studio).
 *
 * The authoritative execution/evaluation writes go through the INTERNAL engine
 * gateway, with the owner resolved from the session (never from the payload).
 * That keeps the ownership check per row while removing the client-forgeable
 * execution mutations from the public API (audit §12A): the engine writes the
 * same tables with the same invariants, but no client can call them.
 */
export function sessionPersistence(ctx: ActionCtx, ownerId: string): RunPersistence {
  return {
    loadConfig: async () => (await loadEffectiveConfig(ctx)).config,
    getAgent: async (agentId, version) => {
      if (version === undefined) {
        return (await ctx.runQuery(api.agents.get, { agentId })) as Record<string, unknown> | null;
      }
      // Pinned load: the immutable snapshot of that exact version, re-checked
      // against the owner on the server.
      const pinned = (await ctx.runQuery(internal.enginePersistence.pinnedAgentForOwner, {
        userId: ownerId,
        agentId,
        version,
      })) as { agent: Record<string, unknown> } | null;
      return pinned?.agent ?? null;
    },
    savePendingState: async (executionId, pendingState) => {
      await ctx.runMutation(internal.enginePersistence.savePendingState, {
        userId: ownerId,
        executionId,
        pendingState,
      } as never);
    },
    createExecution: async (args) =>
      (await ctx.runMutation(internal.enginePersistence.createExecution, {
        ...args,
        userId: ownerId,
      } as never)) as Id<"executions">,
    completeExecution: async (args) => {
      await ctx.runMutation(internal.enginePersistence.completeExecution, {
        ...args,
        userId: ownerId,
      } as never);
    },
    addStep: async (args) =>
      await ctx.runMutation(internal.enginePersistence.addStep, {
        ...args,
        userId: ownerId,
      } as never),
    createApproval: async (args) =>
      (await ctx.runMutation(api.approvals.create, args as never)) as Id<"approvals">,
    isCancelled: async (executionId) =>
      (await ctx.runQuery(internal.enginePersistence.isCancelled, {
        userId: ownerId,
        executionId,
      })) as boolean,
    // Real schedule creation, scoped to the session's own agent by the mutation.
    createSchedule: async (input) =>
      (await ctx.runMutation(api.schedules.createFromTool, input as never)) as {
        scheduleId: string;
        nextRunAt: number;
      },
  };
}

/**
 * Owner-backed persistence for runs that have NO session.
 *
 * Used by deployments (external API / webhook, owner resolved from the verified
 * API key) and by the scheduler (owner is the schedule's owner, and the run is
 * pinned to the version the schedule fired with). The internal gateway
 * re-checks ownership on every row it touches.
 *
 * The explicit mode always wins over the user's current setting: Live Mode still
 * requires a usable key and Demo Mode still never touches the network — neither
 * silently becomes the other.
 */
export function ownerPersistence(
  ctx: ActionCtx,
  opts: {
    ownerId: string;
    agentVersion: number;
    mode: "demo" | "live";
    /**
     * Origin recorded on the execution. "test-lab" is used by the async start
     * of a session run (the record is created by the session, the loop runs
     * sessionless), so provenance stays truthful.
     */
    origin: "test-lab" | "api" | "webhook" | "schedule";
    deploymentId?: Id<"deployments">;
    /** The deployment's knowledge pin (see deployments.deploy). */
    knowledgeDocumentIds?: string[];
  },
): RunPersistence & { lastExecutionId: () => Id<"executions"> | null } {
  const state: { executionId: Id<"executions"> | null } = { executionId: null };
  const owner = opts.ownerId;

  return {
    lastExecutionId: () => state.executionId,
    loadKnowledgePin: async () => opts.knowledgeDocumentIds,
    loadConfig: async () => {
      const row = (await ctx.runQuery(internal.enginePersistence.ownerSettings, {
        userId: owner,
      })) as Record<string, unknown> | null;
      // Decryption is scoped to the owner the API key / schedule resolved to:
      // there is no code path that reads another user's secret.
      const vault = (await ctx.runQuery(internal.secretStore.readForOwner, {
        userId: owner,
        name: SECRET_LLM_API_KEY,
      })) as VaultRow | null;
      // Same owner policy as the session path: the pinned execution mode is
      // unchanged, but a demo workspace never spends the platform credential.
      const demoAccount = (await ctx.runQuery(internal.demoWorkspace.isDemoOwner, {
        userId: owner,
      })) as boolean;
      return { ...(await resolveOwnerConfig(row, vault, { demoAccount })), mode: opts.mode };
    },
    getAgent: async (agentId, version) => {
      const pinned = (await ctx.runQuery(internal.enginePersistence.pinnedAgentForOwner, {
        userId: owner,
        agentId,
        version: version ?? opts.agentVersion,
      })) as { agent: Record<string, unknown> } | null;
      return pinned?.agent ?? null;
    },
    createExecution: async (args) => {
      const executionId: Id<"executions"> = await ctx.runMutation(
        internal.enginePersistence.createExecution,
        {
          ...args,
          userId: owner,
          deploymentId: opts.deploymentId,
          // A run's origin is never upgraded by the caller: a webhook run stays
          // a webhook run, everything else is reported exactly as the caller
          // declared it (deployment API vs. schedule).
          origin:
            args.origin === "webhook"
              ? ("webhook" as const)
              : args.origin === "schedule"
                ? ("schedule" as const)
                : opts.origin,
        } as never,
      );
      state.executionId = executionId;
      return executionId;
    },
    completeExecution: async (args) => {
      await ctx.runMutation(internal.enginePersistence.completeExecution, {
        ...args,
        userId: owner,
      } as never);
    },
    addStep: async (args) =>
      await ctx.runMutation(internal.enginePersistence.addStep, {
        ...args,
        userId: owner,
      } as never),
    savePendingState: async (executionId, pendingState) => {
      await ctx.runMutation(internal.enginePersistence.savePendingState, {
        userId: owner,
        executionId,
        pendingState,
      } as never);
    },
    isCancelled: async (executionId) =>
      (await ctx.runQuery(internal.enginePersistence.isCancelled, {
        userId: owner,
        executionId,
      })) as boolean,
    // Real scheduling is available to sessionless runs too: the internal gateway
    // verifies the agent belongs to the owner the API key resolved to.
    createSchedule: async (input) =>
      (await ctx.runMutation(internal.schedules.createForOwner, {
        userId: owner,
        ...input,
        // The recursion guard must see where the REQUESTING run came from.
        origin: opts.origin,
      } as never)) as { scheduleId: string; nextRunAt: number },
    createApproval: async (args) =>
      (await ctx.runMutation(internal.enginePersistence.createApproval, {
        ...args,
        userId: owner,
      } as never)) as Id<"approvals">,
  };
}
