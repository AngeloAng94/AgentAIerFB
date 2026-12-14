"use node";

/**
 * Agent Runtime — executes a compiled runtime configuration.
 *
 * Loop: input → reasoning → tool selection → permission check →
 * human approval (pauses the run) → tool execution → observation →
 * final output.
 *
 * Architecture: actions cannot access ctx.db, so all persistence goes through
 * runQuery/runMutation to dedicated modules. Tools are resolved ONLY through
 * the compiled config's registry bindings and executed via the engine
 * executors. Demo Mode uses mock executor payloads; Live Mode uses real
 * executors (HTTP, Web Search). Live LLM failures surface as explicit errors —
 * never silent mocks.
 */

import { action, internalAction } from "./_generated/server";
import type { ActionCtx } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { v } from "convex/values";
import { api, internal } from "./_generated/api";

import {
  assertLiveReady,
  chatCompletion,
  isLive,
  LLMError,
  toolDefinitionsFor,
} from "./llm";
import { demoCompletion } from "./demo";
import { compileSpecification, DEFAULT_STEP_TIMEOUT_MS } from "../lib/agent/compiler";
import type { RuntimeConfig } from "../lib/agent/compiler";
import { getExecutor, runTool } from "../lib/agent/executors";
import { httpPolicyFromEnv } from "../lib/agent/urlSafety";
import {
  newToolCallId,
  repairToolMessageContract,
  toolExchangeMessages,
  validateToolMessageContract,
  type RequestedToolCall,
} from "../lib/agent/toolMessages";
import { toolArgumentViolation } from "../lib/agent/toolSchema";
import { serializeFinalOutput } from "../lib/agent/finalOutput";
import {
  MAX_RUNS_PER_OWNER_PER_HOUR,
  schedulerRequiresApproval,
} from "../lib/agent/schedulerPolicy";
import { rateLimitMessage } from "./rateLimits";
import { runLimitForOwner } from "../lib/agent/demoWorkspace";
import { retrieve, formatContext } from "../lib/agent/knowledge";
import { toSpecificationInput } from "../lib/agent/resolution";
import { requireUserId } from "./authz";
import type { ChatMessage, ChatToolCall } from "./llmtypes";
import {
  fillTemplate,
  loadEffectiveConfig,
  loadKnowledgeCorpus,
  loadRegistry,
  RUNTIME_SYSTEM_PROMPT,
} from "./runtimeContext";
import {
  ownerPersistence,
  sessionPersistence,
  type RunPersistence,
} from "./runtimePersistence";
import { notifyApprovalGate } from "./runtimeNotify";

// ── Runtime system prompt (moved to ./runtimeContext.ts) ────────────────────────────────────────────────────

// The runtime system prompt and the server-side context loaders live in
// `./runtimeContext.ts` — this file is the execution loop.

// ── Effective LLM config (server-side) (moved to ./runtimeContext.ts) ───────────────────────────────────────


// ── Registry from tool rows (moved to ./runtimeContext.ts) ──────────────────────────────────────────────────


// ── Knowledge corpus from Convex chunks (moved to ./runtimeContext.ts) ──────────────────────────────────────


// ── Plan resolution through the registry + executors ─────────────────────────

/**
 * How many times the SAME tool may fail (with no successful tool call anywhere
 * in the run) before the run is reported as FAILED instead of "completed".
 *
 * ONE refusal is a legitimate outcome — a model may answer "I cannot do that"
 * and the run is still a real run. Repeating a call that already failed, after
 * being told exactly why it failed, and then falling back to an answer no tool
 * result supports, is not a success and must not be recorded as one.
 */
const REPEATED_TOOL_FAILURE_THRESHOLD = 2;

/**
 * Trace steps for a call that produced NO result: a refused call, an invalid
 * call or a failed execution.
 *
 * TWO steps, deliberately. The `error` step is the truthful trace record (it is
 * persisted with status `failed`). The `observation` step is what the model
 * actually reads: without it the model only ever saw "the tool produced no
 * observation", which told it nothing and made it repeat the identical call.
 * The observation carries the same coded text, so the next turn can correct the
 * arguments or the approach.
 *
 * The ARGUMENTS the model actually sent travel with the error step (`toolInput`).
 * A failed call used to be persisted without its input, so a real trace showed
 * `toolCall.input: {}` for every failure and the only honest diagnosis — "the
 * query was fine, the search itself returned nothing" — was invisible.
 */
function failedCallSteps(opts: {
  name: string;
  description: string;
  toolId?: string;
  /** Exactly what the model supplied for this call. */
  toolInput?: unknown;
  output: string;
}): PlanStep[] {
  return [
    {
      type: "error",
      name: opts.name,
      description: opts.description,
      toolId: opts.toolId,
      toolInput: opts.toolInput,
      output: opts.output,
    },
    {
      type: "observation",
      name: `Observation: ${opts.name}`,
      description: "The tool was not executed.",
      output: opts.output,
    },
  ];
}

interface PlanStep {
  type: string;
  name: string;
  description: string;
  toolId?: string;
  toolInput?: unknown;
  requiresApproval?: boolean;
  output?: string;
}

interface ResolutionResult {
  steps: PlanStep[];
  approval: {
    toolName: string;
    toolId: string;
    toolInput: unknown;
    reason: string;
  } | null;
  usedTools: string[];
  /** Tool calls requested this turn, in execution order (observation binding). */
  toolCalls: RequestedToolCall[];
  /** The call parked at an approval gate, when the run paused. */
  approvalCall: RequestedToolCall | null;
  /**
   * Cancellation was observed before a tool could execute. Set by
   * `resolveToolStep`; the loop must stop immediately (no further step, no
   * final answer, no `completeExecution` that could overwrite `cancelled`).
   */
  cancelled?: boolean;
}

/** Explicit result shape keeps the action's type inference non-circular. */
interface ExecutionResult {
  status: "completed" | "waiting_approval";
  mode: "demo" | "live";
  /** Plain-language explanation of the decisions taken (not private reasoning). */
  reasoning: string;
  plan: string;
  steps: PlanStep[];
  approval: ResolutionResult["approval"];
  finalOutput: string;
  usedTools: string[];
  tokenUsage: { prompt: number; completion: number; total: number };
  duration: number;
  executionId: Id<"executions">;
}

/** Outcome of resolving ONE tool step: trace steps + optional approval gate. */
interface ToolStepOutcome {
  steps: PlanStep[];
  approval: ResolutionResult["approval"];
  usedTool: string | null;
  /**
   * The tool call this step represents. Present for every REQUESTED call —
   * including refusals and the approval gate — because the model must be told
   * what happened to its call, and a resumed run must answer the SAME id.
   */
  toolCall: RequestedToolCall | null;
  /** Cancellation was observed before the side effect; nothing executed. */
  cancelled?: boolean;
}

/** Runtime hooks that need persistence (real scheduling). */
interface ResolutionHooks {
  /** Live Mode only: persist a real schedule for the scheduler tool. */
  createSchedule?: (input: {
    schedule: string;
    task: string;
    /** Origin of the requesting run (the recursion guard reads it). */
    origin?: string;
  }) => Promise<{ scheduleId: string; nextRunAt: number }>;
  /**
   * The runtime's cancellation checkpoint. Consulted before EVERY tool
   * execution (including the real scheduler hook and the HTTP/search executor),
   * so an observed cancellation prevents every remaining side effect.
   */
  isCancelled?: () => Promise<boolean>;
}

/**
 * Resolve ONE tool call through the compiled registry:
 * permission check → approval gate → real executor → observation.
 *
 * Every iteration of the agent loop goes through this function, so a tool call
 * made in turn 1 and a tool call made in turn 5 follow exactly the same path.
 */
async function resolveToolStep(
  step: PlanStep,
  rc: RuntimeConfig,
  live: boolean,
  hooks?: ResolutionHooks,
  opts?: {
    /**
     * A human already decided this exact step: the gate is not re-opened. It is
     * set ONLY by the resume path, after the approval was re-authorized against
     * the pinned version — it never bypasses the permission check above.
     */
    approvedOnce?: boolean;
    /** Origin of the requesting run (drives the schedule-recursion policy). */
    origin?: string;
  },
): Promise<ToolStepOutcome> {
  const binding = rc.tools.find((t) => t.toolId === String(step.toolId).toLowerCase());
  if (!binding) {
    // Tools are resolved ONLY through the compiled registry: a tool the agent
    // does not declare can never be executed.
    return {
      steps: failedCallSteps({
        name: String(step.name || "Tool call"),
        description: "Tool not part of this agent's configuration.",
        toolId: String(step.toolId),
        toolInput: step.toolInput,
        output: `TOOL_NOT_AUTHORIZED: Tool "${String(step.toolId)}" is not part of this agent's configuration.`,
      }),
      approval: null,
      usedTool: null,
      toolCall: {
        id: newToolCallId(String(step.toolId)),
        toolId: String(step.toolId),
        input: step.toolInput ?? null,
      },
    };
  }

  // One stable id per requested call: the approval gate persists it and the
  // resume answers it, so the conversation stays a valid tool-call exchange even
  // across a pause that can last hours.
  const call: RequestedToolCall = {
    id: newToolCallId(binding.toolId),
    toolId: binding.toolId,
    input: step.toolInput ?? null,
  };

  // Permission decision produced by the compiler for this binding.
  if (binding.authorized === false) {
    // Permission check: the agent's permission mode must cover the tool's
    // declared scopes, otherwise the call is refused (never executed).
    const refusal = `TOOL_NOT_AUTHORIZED: ${
      binding.authorizationReason ||
      `Tool "${binding.name}" is not allowed by the agent's permission mode.`
    }`;
    return {
      steps: failedCallSteps({
        name: String(step.name || binding.name),
        description: "Permission check failed",
        toolId: binding.toolId,
        toolInput: step.toolInput,
        output: refusal,
      }),
      approval: null,
      usedTool: null,
      toolCall: call,
    };
  }

  // The Scheduler tool creates REAL recurring work, so it is gated by default:
  // an agent must not be able to unilaterally commit its owner to a repeating
  // cost. (A deployment may waive this explicitly — see schedulerPolicy.)
  const schedulerGate =
    binding.executor === "scheduler" && schedulerRequiresApproval() && opts?.approvedOnce !== true;
  const needsApproval =
    opts?.approvedOnce !== true &&
    (step.requiresApproval === true ||
      rc.permissions.requiresApproval.some((n) => n.toLowerCase() === binding.name.toLowerCase()) ||
      binding.requiresApproval ||
      schedulerGate);

  if (needsApproval) {
    const approval = {
      toolName: binding.name,
      toolId: binding.toolId,
      toolInput: step.toolInput ?? null,
      reason: schedulerGate
        ? `Tool "${binding.name}" starts recurring work and requires human approval before it is created.`
        : `Tool "${binding.name}" is configured to require human approval.`,
    };
    return {
      steps: [
        {
          type: "approval",
          name: `Approval required: ${binding.name}`,
          description: "This step needs human sign-off before it runs.",
          // The pending tool call travels with the gate step: resumeAfterApproval
          // executes exactly this tool once a human approves it.
          toolId: binding.toolId,
          toolInput: step.toolInput ?? approval.toolInput ?? null,
          requiresApproval: true,
        },
      ],
      approval,
      usedTool: null,
      toolCall: call,
    };
  }

  // ── Argument validation BEFORE anything is executed ──
  // A model can (and in a real Live run DID) call a tool with empty arguments
  // (`{}`). The call must never reach the executor in that state: the tool's own
  // required-argument schema is enforced here, and the refusal is handed back as
  // a structured, actionable observation so the model can correct the call
  // instead of silently repeating it. `usedTool` stays null — an invalid call is
  // not a successful tool execution.
  //
  // ORDER MATTERS: the permission check and the approval gate above run FIRST,
  // so a call that needs human sign-off always reaches a human — an argument
  // problem must never make an approval-gated action disappear without a
  // decision. Once approved, the call is validated here like any other.
  const violation = toolArgumentViolation(binding.name, binding.inputSchema, step.toolInput);
  if (violation) {
    return {
      steps: failedCallSteps({
        name: String(step.name || binding.name),
        description: "Required tool arguments are missing.",
        toolId: binding.toolId,
        toolInput: step.toolInput,
        output: violation.message,
      }),
      approval: null,
      usedTool: null,
      toolCall: call,
    };
  }

  // ── Cancellation checkpoint ──
  // Reached only for a call that WOULD execute (permission granted, no gate,
  // arguments valid). If the run was cancelled while the model was thinking —
  // or by an earlier call in this same turn — NOTHING executes: the loop stops
  // and the execution stays terminally `cancelled`.
  if (hooks?.isCancelled && (await hooks.isCancelled())) {
    return { steps: [], approval: null, usedTool: null, toolCall: null, cancelled: true };
  }

  // ── Real scheduler (Live Mode): the schedule is persisted, not just noted ──
  // Demo Mode keeps the mock executor: a simulation never creates real product
  // state. A Live Mode run without a schedulable owner falls back to the
  // executor, which reports explicitly that it only recorded the intent.
  if (binding.executor === "scheduler" && live && hooks?.createSchedule) {
    const input = (step.toolInput as Record<string, unknown>) || {};
    const expression = String(input.schedule ?? "");
    const task = String(input.task ?? step.description ?? "Scheduled task");
    try {
      const created = await hooks.createSchedule({ schedule: expression, task, origin: opts?.origin });
      const outputText = JSON.stringify(
        {
          scheduleId: created.scheduleId,
          schedule: expression,
          nextRunAt: new Date(created.nextRunAt).toISOString(),
          status: "scheduled",
          note: "Real schedule: the same runtime will run this agent when it is due.",
        },
        null,
        2,
      );
      return {
        steps: [
          {
            type: "tool_call",
            name: String(step.name || binding.name),
            description: step.description ?? "",
            toolId: binding.toolId,
            toolInput: step.toolInput ?? {},
            output: outputText,
            requiresApproval: false,
          },
          {
            type: "observation",
            name: `Observation: ${binding.name}`,
            description: "Result observed from the tool call",
            output: outputText,
          },
        ],
        approval: null,
        usedTool: binding.toolId,
        toolCall: call,
      };
    } catch (err) {
      const rawError = err instanceof Error ? err.message : String(err);
      return {
        steps: failedCallSteps({
          name: String(step.name || binding.name),
          description: "The schedule could not be created",
          toolId: binding.toolId,
          toolInput: step.toolInput ?? {},
          output: `${rawError.split(":")[0].startsWith("SCHEDULER") ? rawError.split(":")[0] : "TOOL_FAILED"}: ${rawError}`,
        }),
        approval: null,
        usedTool: null,
        toolCall: call,
      };
    }
  }

  const executor = getExecutor(binding.executor);
  const execResult = await runTool(
    executor,
    (step.toolInput as Record<string, unknown>) || {},
    {
      mode: live ? "live" : "demo",
      mockResponse: binding.mockResponse,
      timeoutMs: binding.timeoutMs || DEFAULT_STEP_TIMEOUT_MS,
      // Outbound HTTP policy (allowlist + SSRF guard), resolved from the
      // deployment environment — never from model output.
      httpPolicy: httpPolicyFromEnv(),
      // A human approved THIS call: the HTTP executor may send a write method
      // to a destination the operator did not explicitly allowlist.
      approved: opts?.approvedOnce === true,
    },
    binding.maxRetries ?? 1,
  );

  if (execResult.ok) {
    const outputText =
      typeof execResult.output === "string"
        ? execResult.output
        : JSON.stringify(execResult.output, null, 2);
    return {
      steps: [
        {
          type: "tool_call",
          name: String(step.name || binding.name),
          description: step.description ?? "",
          toolId: binding.toolId,
          toolInput: step.toolInput ?? {},
          output: outputText,
          requiresApproval: false,
        },
        {
          type: "observation",
          name: `Observation: ${binding.name}`,
          description: "Result observed from the tool call",
          output: outputText,
        },
      ],
      approval: null,
      usedTool: binding.toolId,
      toolCall: call,
    };
  }

  const rawError = execResult.error || "Tool execution failed.";
  const code = /timed out|timeout/i.test(rawError) ? "TOOL_TIMEOUT" : "TOOL_FAILED";
  return {
    steps: failedCallSteps({
      name: String(step.name || binding.name),
      description: "Tool execution failed",
      toolId: binding.toolId,
      toolInput: step.toolInput ?? {},
      output: `${code}: ${rawError}`,
    }),
    approval: null,
    // A failed call is NOT a successful tool execution.
    usedTool: null,
    toolCall: call,
  };
}

/** Resolve a one-shot plan (every declared step, in order). */
async function resolvePlan(
  plan: Record<string, unknown>,
  rc: RuntimeConfig,
  live: boolean,
  hooks?: ResolutionHooks,
  opts?: { origin?: string },
): Promise<ResolutionResult> {
  const rawSteps = (Array.isArray(plan.steps) ? plan.steps : []) as PlanStep[];
  const steps: PlanStep[] = [];
  const usedTools: string[] = [];
  const toolCalls: RequestedToolCall[] = [];
  let approval: ResolutionResult["approval"] = null;
  let approvalCall: RequestedToolCall | null = null;

  for (const step of rawSteps.slice(0, rc.limits.maxIterations)) {
    if (step.type === "tool_call" && step.toolId) {
      const outcome = await resolveToolStep(step, rc, live, hooks, opts);
      steps.push(...outcome.steps);
      if (outcome.usedTool) usedTools.push(outcome.usedTool);
      if (outcome.toolCall) toolCalls.push(outcome.toolCall);
      if (outcome.cancelled) {
        // Cancellation observed before this step executed: stop the plan.
        return { steps, approval: null, usedTools, toolCalls, approvalCall: null, cancelled: true };
      }
      if (outcome.approval) {
        approval = outcome.approval;
        approvalCall = outcome.toolCall;
        break; // pause the run at the gate
      }
    } else {
      steps.push({ ...step, description: step.description ?? "" });
    }
  }
  return { steps, approval, usedTools, toolCalls, approvalCall, cancelled: false };
}

/** Strip a markdown code fence around a model JSON answer. */
function stripCodeFence(text: string): string {
  return text
    .trim()
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/```\s*$/i, "");
}

/** Observations produced by a batch of resolved steps (fed back to the model). */
function observationsFrom(steps: PlanStep[]): string[] {
  return steps
    .filter((s) => s.type === "observation" && s.output !== undefined)
    .map((s) => String(s.output));
}

// ── Run context: who runs, and where the run is persisted ────────────────────
//
// The loop below is the ONLY agent execution engine. Two callers reach it:
//
//   • a signed-in session (Test Lab / Agent Studio) — identity and persistence
//     come from the session, exactly as before;
//   • a deployment (external API / webhook) — identity comes from the verified
//     deployment API key, the specification comes from the PINNED agent
//     version, and persistence goes through the internal gateway.
//
// Only the identity source, the specification source and the persistence target
// differ; validation, tool resolution, permissions, approvals, executors,
// knowledge retrieval and result shapes are identical.

interface RunArgs {
  agentId: Id<"agents">;
  input: string;
  memoryContext?: string;
  /** Owner resolved server-side (session user or API-key owner). */
  ownerId: string;
  origin?: "test-lab" | "api" | "webhook" | "schedule";
  deploymentId?: Id<"deployments">;
  /** Explicit mode for deployment runs (never inferred, never a fallback). */
  modeOverride?: "demo" | "live";
  /** Caller metadata recorded with the execution (external API). */
  metadata?: string;
  /**
   * Run an execution record that ALREADY exists (the async start path). The loop
   * never creates a second record for the same run.
   */
  existingExecutionId?: Id<"executions">;
}

/**
 * Run state written to the execution when it parks at an approval gate.
 * It is the whole reason a resume can CONTINUE the agent loop: conversation,
 * counters and the exact tool call the human is deciding on.
 */
interface PersistedRunState {
  messages: ChatMessage[];
  iterations: number;
  order: number;
  usedTools: string[];
  tokenUsage: { prompt: number; completion: number; total: number };
  /** The call parked at the gate — the resume answers THIS id. */
  pending: RequestedToolCall | null;
  /** Raw model answer of the requesting turn (valid assistant `content`). */
  pendingRaw: string;
}

/** How a resume re-enters `runAgentExecution` (same record, pinned version). */
interface ResumeState {
  executionId: Id<"executions">;
  agentVersion: number;
  mode: "demo" | "live";
  messages: ChatMessage[];
  iterations: number;
  order: number;
  usedTools: string[];
  tokenUsage: { prompt: number; completion: number; total: number };
}

// The run-persistence gateways (session and owner backed) live in
// `./runtimePersistence.ts`.

// ── Approval notification (the real delivery channel) (moved to ./runtimeNotify.ts) ─────────────────────────
//
// Pausing is only useful when a human is actually told. The channel is the
// owner's own endpoint (encrypted in the vault, or the deployment environment
// variable as an operator fallback), the payload carries no secret, the
// signature proves the origin, and the outcome is written to the execution
// trace AND to the `approvalNotifications` audit table.



// ── Actions ───────────────────────────────────────────────────────────────────

/**
 * Per-user usage guard (no tiers, no billing): a single account cannot start an
 * unbounded number of runs. Exceeding it is an explicit coded error. Demo
 * workspaces are real accounts with STRICTER quotas: one verified email = one
 * identity = one quota, so "just try the demo again" can never be used to mint
 * unlimited fresh capacity.
 */
async function assertRunQuota(ctx: ActionCtx, owner: string): Promise<void> {
  const demoAccount = (await ctx.runQuery(internal.demoWorkspace.isDemoOwner, {
    userId: owner,
  })) as boolean;
  const quota = (await ctx.runMutation(internal.rateLimits.consumeInternal, {
    key: `runs-hourly:${owner}`,
    limit: runLimitForOwner({
      isDemoAccount: demoAccount,
      standardLimit: MAX_RUNS_PER_OWNER_PER_HOUR,
    }),
    windowMs: 60 * 60 * 1000,
  })) as { allowed: boolean; limit: number; retryAfterMs: number; used: number };
  if (!quota.allowed) {
    throw new Error(rateLimitMessage("executions per hour", quota));
  }
}

/** Execute an agent: persists the run, pauses on approval gates. */
export const executeAgent = action({
  args: {
    agentId: v.id("agents"),
    input: v.string(),
    memoryContext: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<ExecutionResult> => {
    // The single identity guard: no session — and no guest-era anonymous
    // account — reaches the runtime (see ./authz).
    const userId = await requireUserId(ctx);
    const owner = String(userId);
    await assertRunQuota(ctx, owner);
    return await runAgentExecution(ctx, sessionPersistence(ctx, owner), {
      agentId: args.agentId,
      input: args.input,
      memoryContext: args.memoryContext,
      ownerId: owner,
      origin: "test-lab",
    });
  },
});

/**
 * Start an execution and return its id IMMEDIATELY (Test Lab live lifecycle).
 *
 * The record is created here (queued/running), then the SAME loop runs as a
 * scheduled work item pinned to the agent version the caller started from. The
 * UI can therefore subscribe to the real execution record and observe status
 * and steps as they are persisted, and can cancel it by id while it runs —
 * instead of waiting for a synchronous action to return.
 *
 * Semantics are unchanged: one engine, one record, version pinning, approvals,
 * quota. `executeAgent` (the synchronous form) is kept for callers that need the
 * final result in one call.
 */
export const startExecution = action({
  args: {
    agentId: v.id("agents"),
    input: v.string(),
    memoryContext: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<{ executionId: Id<"executions"> }> => {
    const userId = await requireUserId(ctx);
    const owner = String(userId);
    const input = args.input.trim();
    if (input === "") throw new Error("INPUT_REQUIRED:Provide an input for this execution.");
    await assertRunQuota(ctx, owner);

    const p = sessionPersistence(ctx, owner);
    const llmConfig = await p.loadConfig();
    // Live Mode without a usable key fails explicitly (no silent demo run) —
    // before any execution record exists.
    assertLiveReady(llmConfig);
    const live = isLive(llmConfig);
    const mode: "demo" | "live" = live ? "live" : "demo";

    const agent = await p.getAgent(args.agentId);
    if (!agent) throw new Error("NOT_FOUND:Agent not found.");
    const agentVersion = Number(agent.version || 1);

    const executionId = await p.createExecution({
      agentId: args.agentId,
      agentVersion,
      input,
      mode,
      origin: "test-lab",
    });
    await ctx.scheduler.runAfter(0, internal.runtime.runSessionExecution, {
      executionId,
      agentId: args.agentId,
      ownerId: owner,
      agentVersion,
      mode,
      input,
      memoryContext: args.memoryContext,
    });
    return { executionId };
  },
});

/**
 * Scheduled half of `startExecution`: run an execution record that already
 * exists, through the ONE loop, with no session (the owner is passed down
 * server-side and re-checked per row).
 */
export const runSessionExecution = internalAction({
  args: {
    executionId: v.id("executions"),
    agentId: v.id("agents"),
    ownerId: v.string(),
    agentVersion: v.number(),
    mode: v.union(v.literal("demo"), v.literal("live")),
    input: v.string(),
    memoryContext: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const p = ownerPersistence(ctx, {
      ownerId: args.ownerId,
      agentVersion: args.agentVersion,
      mode: args.mode,
      origin: "test-lab",
    });
    return await runAgentExecution(ctx, p, {
      agentId: args.agentId,
      input: args.input,
      memoryContext: args.memoryContext,
      ownerId: args.ownerId,
      origin: "test-lab",
      modeOverride: args.mode,
      existingExecutionId: args.executionId,
    });
  },
});

/**
 * Execution core — one loop for every caller. Invoked by `executeAgent` (session)
 * and by `runForDeployment` (deployment API / webhook).
 */
async function runAgentExecution(
  ctx: ActionCtx,
  p: RunPersistence,
  args: RunArgs,
  resume?: ResumeState,
): Promise<ExecutionResult> {
    const input = args.input.trim();
    if (input === "") throw new Error("INPUT_REQUIRED:Provide an input for this execution.");
    const { agentId } = args;
    const startTime = Date.now();
    // ── Built-in registry reconciliation, BEFORE tool resolution ──
    // An execution must never compile or run against STALE built-in tool
    // definitions. An existing deployment can start a run (Test Lab, deployment
    // API, webhook or the scheduler) before anyone opens Create Agent or the
    // Toolbox, so the same idempotent reconciliation is invoked here — once per
    // execution, before the registry is read. It is an INTERNAL mutation because
    // a deployment/scheduled run has no session; see ./seed.
    await ctx.runMutation(internal.seed.reconcileBuiltinTools, {});
    const llmConfig = await p.loadConfig();
    // Live Mode without a usable key fails explicitly (no silent demo run).
    assertLiveReady(llmConfig);
    // A resumed run keeps the mode it was CREATED with, whatever Settings say
    // now; a fresh run uses the caller's explicit mode (deployment/schedule) or
    // the user's current setting (Test Lab).
    const live = resume
      ? resume.mode === "live"
      : args.modeOverride
        ? args.modeOverride === "live"
        : isLive(llmConfig);

    // A resume compiles the PINNED version, so an edit made while the run was
    // awaiting approval cannot change what the approved step executes.
    const agent = await p.getAgent(agentId, resume?.agentVersion);
    if (!agent) throw new Error("NOT_FOUND:Agent not found.");
    const agentVersion = resume?.agentVersion ?? Number(agent.version || 1);

    // Create the execution record first (survives refresh/restart)
    // The execution owner is derived server-side (session or API key).
    // A resume reuses the SAME record: the run continues, it never forks.
    const execId: Id<"executions"> =
      resume?.executionId ??
      args.existingExecutionId ??
      (await p.createExecution({
        agentId,
        agentVersion,
        input,
        mode: live ? "live" : "demo",
        deploymentId: args.deploymentId,
        origin: args.origin,
        metadata: args.metadata,
      }));

    try {
      // ── Compile: AgentSpecification → runtime config ──
      // The agent document is normalized first (an agent created before the
      // canonical specification was persisted still carries its tool
      // assignment in `toolIds`), then Validation → Dependency Resolution →
      // Compiler run exactly as they do in the Studio.
      const registry = await loadRegistry(ctx);
      const compiled = compileSpecification(toSpecificationInput(agent), {
        registry,
        liveMode: live,
      });
      if (!compiled.ok || !compiled.config) {
        // Structured failure: tool/spec problems keep their own code and list
        // the tools that have to be configured, never a generic message.
        const code = compiled.errorCode ?? "SPEC_INVALID";
        const missing = compiled.requiredTools.filter((t) => t.status !== "ready");
        const missingText =
          missing.length > 0
            ? ` Required tools: ${missing
                .map((t) => `${t.toolName} (${t.toolId}: ${t.status})`)
                .join(", ")}.`
            : "";
        throw new Error(
          `${code}:${compiled.errors.join(" ") || "Agent configuration is invalid."}${missingText}`,
        );
      }
      const rc = compiled.config;

      // ── Knowledge retrieval (real, over stored vectors) ──
      let contextBlock = "";
      if (rc.knowledge.length > 0) {
        // A deployment run retrieves its PINNED corpus; a session/schedule run
        // has no pin and keeps the live corpus (undefined).
        const pinnedKnowledge = await p.loadKnowledgePin?.();
        const corpus = await loadKnowledgeCorpus(ctx, agentId, args.ownerId, pinnedKnowledge);
        if (corpus.length > 0) {
          const results = retrieve(input, corpus, 4);
          if (results.length > 0) contextBlock = formatContext(results);
        }
      }

      // ── System prompt ──
      const toolLines = rc.tools
        .map(
          (t) =>
            `- ${t.name} (${t.toolId})${t.executable ? "" : " [demo tool — returns representative data]"}: ${t.description}`,
        )
        .join("\n");
      const knowledgeLines = rc.knowledge
        .map(
          (k) =>
            `- ${k.name} (${k.type}${k.retrievable ? ", indexed for retrieval" : ", configured only"})`,
        )
        .join("\n");
      const systemPrompt = fillTemplate(RUNTIME_SYSTEM_PROMPT, {
        role: rc.role,
        name: String(agent.name),
        goal: String(agent.goal),
        instructions: rc.instructions || "(none)",
        guardrails: rc.guardrails.length > 0 ? rc.guardrails.join("\n- ") : "(none)",
        tools: toolLines || "(none)",
        knowledge: knowledgeLines || "(none)",
        contextBlock: contextBlock ? `RETRIEVED KNOWLEDGE CONTEXT:\n${contextBlock}` : "",
      });

      const memoryLine = args.memoryContext ? `\n\nEarlier context:\n${args.memoryContext}` : "";
      // A resume continues the SAME conversation; a fresh run starts one.
      const messages: ChatMessage[] = resume
        ? [...resume.messages]
        : [
            { role: "system", content: systemPrompt },
            { role: "user", content: `Execute this task: ${input}${memoryLine}` },
          ];

      // ── Agent loop ──
      // Each turn the model either requests tool(s) — resolved through the same
      // permission/approval/executor path as the Test Lab — or returns the final
      // answer. Tool results are appended to the conversation as observations
      // BEFORE the next model turn, so a final answer is only ever accepted with
      // the real observations in context.
      const maxIterations = Math.max(1, Number(rc.limits.maxIterations) || 1);
      const createScheduleHook = p.createSchedule;
      // ── Cancellation checkpoints ──
      // The server-side execution record is the single source of truth for
      // "was this cancelled": the loop re-reads it before every model call and
      // before every tool execution, so a cancel request really stops the run
      // instead of only relabelling it.
      const checkCancelled = async (): Promise<boolean> =>
        p.isCancelled ? await p.isCancelled(execId) : false;
      const cancelledError = () => new Error("EXECUTION_CANCELLED:Cancelled by the user.");
      const resolutionHooks: ResolutionHooks = {
        ...(createScheduleHook
          ? {
              createSchedule: (input: {
                schedule: string;
                task: string;
                origin?: string;
              }) => createScheduleHook({ ...input, agentId, mode: live ? "live" : "demo" }),
            }
          : {}),
        isCancelled: checkCancelled,
      };
      const resolutionOpts = { origin: args.origin };
      // Native function-calling declarations for the agent's compiled tools.
      const toolDefinitions = toolDefinitionsFor(
        rc.tools.map((t) => ({
          toolId: t.toolId,
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        })),
      );
      const allSteps: PlanStep[] = [];
      const usedTools: string[] = resume ? [...resume.usedTools] : [];
      // Truthful tool-outcome tally. `usedTools` records what really executed;
      // these two records keep the run's STATUS honest when the model keeps
      // failing a call and then answers without a grounded result.
      const failedCallsByTool = new Map<string, number>();
      let successfulToolCalls = 0;
      const recordToolOutcomes = (steps: PlanStep[]) => {
        successfulToolCalls += steps.filter((s) => s.type === "tool_call").length;
        for (const step of steps) {
          if (step.type !== "error") continue;
          const toolId = String(step.toolId ?? "unknown");
          failedCallsByTool.set(toolId, (failedCallsByTool.get(toolId) ?? 0) + 1);
        }
      };
      let approval: ResolutionResult["approval"] = null;
      let pendingCall: RequestedToolCall | null = null;
      let pendingRaw = "";
      let reasoning = "";
      let finalOutput = "";
      let iterations = resume?.iterations ?? 0;
      let order = resume?.order ?? 0;
      let tokenUsage = resume
        ? { ...resume.tokenUsage }
        : { prompt: 0, completion: 0, total: 0 };

      // Steps are persisted as they happen: a run that fails or pauses later
      // still carries the complete trace of what really executed.
      const persistSteps = async (stepsToPersist: PlanStep[]) => {
        for (const step of stepsToPersist) {
          await p.addStep({
            executionId: execId,
            order: order++,
            type: step.type,
            name: step.name,
            status:
              step.type === "approval"
                ? "awaiting-approval"
                : step.type === "error"
                  ? "failed"
                  : "completed",
            input: (step.toolInput as never) ?? undefined,
            output: (step.output as never) ?? undefined,
            toolCall: step.toolId
              ? {
                  toolId: step.toolId,
                  toolName: rc.tools.find((t) => t.toolId === step.toolId)?.name || step.toolId,
                  input: (step.toolInput as never) ?? {},
                  // `output` is a required field of the toolCall validator: a
                  // tool call that has not produced output yet (approval gate)
                  // stores null.
                  output: (step.output as never) ?? null,
                  durationMs: undefined,
                }
              : undefined,
            requiresApproval: step.requiresApproval === true,
          });
        }
      };

      while (true) {
        // ── Cancellation checkpoint BEFORE the model call ──
        // No further model turn is started once cancellation is observed.
        if (await checkCancelled()) throw cancelledError();
        if (iterations >= maxIterations) {
          // Explicit, classified failure — the loop never runs unbounded and
          // never fabricates an answer it did not receive.
          throw new Error(
            `MAX_ITERATIONS:The agent reached the maximum number of iterations (${maxIterations}) without producing a final answer.`,
          );
        }
        iterations += 1;

        // ── Model turn: real provider (Live) or the Demo Mode mock ──
        let modelRaw: string;
        let nativeCalls: ChatToolCall[] = [];
        if (live) {
          try {
            // Defensive: a provider rejects a structurally invalid conversation
            // outright, so a legacy/repaired history is normalised here rather
            // than costing a whole turn to a 400.
            if (validateToolMessageContract(messages).length > 0) {
              messages.splice(0, messages.length, ...repairToolMessageContract(messages));
            }
            const response = await chatCompletion(llmConfig, messages, {
              temperature: rc.model.temperature,
              maxTokens: rc.model.maxTokens,
              // Declare the compiled tools natively so a real model can call them
              // the standard way (and so its tool_calls are grounded in tools the
              // request actually offered).
              tools: toolDefinitions,
            });
            modelRaw = response.content;
            nativeCalls = response.toolCalls;
            tokenUsage = {
              prompt: tokenUsage.prompt + response.tokenUsage.prompt,
              completion: tokenUsage.completion + response.tokenUsage.completion,
              total: tokenUsage.total + response.tokenUsage.total,
            };
          } catch (err) {
            if (err instanceof LLMError) {
              // Already coded (LLM_AUTH, LLM_TIMEOUT, LLM_NOT_CONFIGURED, ...):
              // Live Mode surfaces the real failure instead of mocking it.
              throw new Error(err.message);
            }
            throw err;
          }
        } else {
          modelRaw = demoCompletion(messages);
          tokenUsage = {
            prompt: tokenUsage.prompt + 1200,
            completion: tokenUsage.completion + 800,
            total: tokenUsage.total + 2000,
          };
        }

        let plan: Record<string, unknown>;
        try {
          plan = JSON.parse(stripCodeFence(modelRaw)) as Record<string, unknown>;
        } catch {
          plan = {
            reasoning: "The model returned a free-form response.",
            steps: [],
            finalOutput: modelRaw,
          };
        }
        if (plan.reasoning) reasoning = String(plan.reasoning);

        // ── Demo Mode: the scripted plan is a single-turn fixture ──
        // `mockExecuteAgent` is a pure function of the task prompt: it always
        // returns the SAME plan, including its tool steps. Once the conversation
        // holds an answered tool exchange (which can only happen when a resumed
        // run continues the loop after an approval gate), replaying those steps
        // would re-open the very gate a human just decided — forever, because a
        // script cannot react to the observation. The labelled single-turn
        // semantics are therefore kept: the scripted final answer is taken and
        // the already-executed steps are never replayed. Live Mode is unaffected:
        // a real model reacts to the observation and plans the next turn itself.
        if (!live && plan.finalOutput !== undefined && messages.some((m) => m.role === "tool")) {
          finalOutput = serializeFinalOutput(plan.finalOutput);
          break;
        }

        // ── Native function calls (real OpenAI tool calling) ──
        // Declared tools come back as `tool_calls`; each one is resolved through
        // exactly the same permission/approval/executor path, and EVERY call is
        // answered with a `role: "tool"` message carrying its own id, so the
        // conversation is a valid exchange the provider will accept.
        if (nativeCalls.length > 0) {
          const answered: Array<{ call: RequestedToolCall; observation: string }> = [];
          let pausedAtGate = false;
          for (const native of nativeCalls) {
            let parsedInput: unknown = {};
            try {
              parsedInput = native.function.arguments ? JSON.parse(native.function.arguments) : {};
            } catch {
              parsedInput = {};
            }
            const outcome = await resolveToolStep(
              {
                type: "tool_call",
                name: native.function.name,
                description: "",
                toolId: native.function.name,
                toolInput: parsedInput,
                requiresApproval: false,
              },
              rc,
              live,
              resolutionHooks,
              resolutionOpts,
            );
            // Cancellation observed before this call executed: stop now — the
            // remaining native calls of this turn must not run either.
            if (outcome.cancelled) throw cancelledError();
            allSteps.push(...outcome.steps);
            if (outcome.usedTool) usedTools.push(outcome.usedTool);
            recordToolOutcomes(outcome.steps);
            await persistSteps(outcome.steps);
            if (outcome.approval) {
              approval = outcome.approval;
              pendingCall = outcome.toolCall;
              pendingRaw = modelRaw;
              pausedAtGate = true;
              break;
            }
            const observed = observationsFrom(outcome.steps);
            answered.push({
              call: outcome.toolCall ?? {
                id: native.id,
                toolId: native.function.name,
                input: parsedInput,
              },
              observation:
                observed.length > 0
                  ? observed.join("\n\n")
                  : `The tool "${native.function.name}" produced no observation.`,
            });
          }
          if (pausedAtGate) break;
          messages.push(...toolExchangeMessages(modelRaw, answered));
          continue;
        }

        // ── One-shot plan: resolve every declared step, in order ──
        if (Array.isArray(plan.steps)) {
          const resolved = await resolvePlan(plan, rc, live, resolutionHooks, resolutionOpts);
          if (resolved.cancelled) throw cancelledError();
          allSteps.push(...resolved.steps);
          usedTools.push(...resolved.usedTools);
          recordToolOutcomes(resolved.steps);
          await persistSteps(resolved.steps);
          if (resolved.approval) {
            approval = resolved.approval;
            pendingCall = resolved.approvalCall;
            pendingRaw = modelRaw;
            break;
          }
          // A tool was REQUESTED this turn: the model must receive the result (or
          // the coded failure) and take another turn before any final answer is
          // accepted. A `finalOutput` returned in the same turn as a tool call is
          // deliberately IGNORED — that was the legacy path that let a model
          // answer without ever seeing an observation. In Demo Mode the "model"
          // is a deterministic script with no ability to react, so its scripted
          // plan keeps its labelled single-turn semantics.
          const needsAnotherTurn =
            resolved.toolCalls.length > 0 && (live || plan.finalOutput === undefined);
          if (needsAnotherTurn) {
            const observed = observationsFrom(resolved.steps);
            messages.push(
              ...toolExchangeMessages(
                modelRaw,
                resolved.toolCalls.map((call) => ({
                  call,
                  observation:
                    observed.length > 0
                      ? observed.join("\n\n")
                      : `The tool "${call.toolId}" was requested but produced no observation.`,
                })),
              ),
            );
            continue;
          }
          finalOutput = serializeFinalOutput(plan.finalOutput);
          break;
        }

        // ── Single tool request ──
        if (plan.toolId !== undefined && plan.toolId !== null && String(plan.toolId) !== "") {
          const outcome = await resolveToolStep(
            {
              type: "tool_call",
              name: String(plan.name ?? plan.toolName ?? "Tool call"),
              description: String(plan.description ?? ""),
              toolId: String(plan.toolId),
              toolInput: plan.toolInput,            requiresApproval: plan.requiresApproval === true,
          },
            rc,
            live,
            resolutionHooks,
            resolutionOpts,
          );
          if (outcome.cancelled) throw cancelledError();
          allSteps.push(...outcome.steps);
          if (outcome.usedTool) usedTools.push(outcome.usedTool);
          recordToolOutcomes(outcome.steps);
          await persistSteps(outcome.steps);
          if (outcome.approval) {
            approval = outcome.approval;
            pendingCall = outcome.toolCall;
            pendingRaw = modelRaw;
            break;
          }
          const observations = observationsFrom(outcome.steps);
          // The call is answered with the observation or the coded refusal, bound
          // to the id the model used: a requested tool always gets another turn.
          messages.push(
            ...toolExchangeMessages(modelRaw, [
              {
                call: outcome.toolCall ?? {
                  id: newToolCallId(String(plan.toolId)),
                  toolId: String(plan.toolId),
                  input: plan.toolInput ?? null,
                },
                observation:
                  observations.length > 0
                    ? observations.join("\n\n")
                    : `The tool "${String(plan.toolId)}" produced no observation. Use only the available tools, or answer with finalOutput.`,
              },
            ]),
          );
          continue;
        }

        // ── Final answer ──
        // A structured `finalOutput` (an array of item objects, a report object)
        // is serialized as readable JSON; a string answer is preserved exactly.
        // `String(value)` must never be used here: it collapses any object to
        // "[object Object]" (real execution k972nneszrtfkczeykqayh0hdn8fa90g).
        finalOutput =
          plan.finalOutput === undefined ? modelRaw : serializeFinalOutput(plan.finalOutput);
        break;
      }

      // ── Cancellation checkpoint BEFORE parking or completing ──
      // The loop has produced its outcome; re-read the record one last time so
      // a cancellation that landed during the final turn can never be turned
      // into a `waiting_approval`/`completed` result.
      if (await checkCancelled()) throw cancelledError();

      if (approval) {
        // ── Pause: persist the RUN STATE and the approval gate ──
        // The state (conversation + counters + the parked call) is what lets a
        // resume answer the model's own tool call and keep looping. Without it
        // the resume could only run the tool in isolation and stop.
        if (p.savePendingState) {
          const snapshot: PersistedRunState = {
            messages: repairToolMessageContract(messages),
            iterations,
            order,
            usedTools,
            tokenUsage,
            pending: pendingCall,
            pendingRaw,
          };
          await p.savePendingState(
            execId,
            snapshot as unknown as Record<string, unknown>,
          );
        }
        const approvalId = await p.createApproval({
          executionId: execId,
          stepOrder: order,
          toolName: approval.toolName,
          reason: approval.reason,
          toolInput: (approval.toolInput as never) ?? undefined,
        });
        order += 1;
        // Persist through the run's own gateway: a sessionless run has no
        // session, so the session-scoped mutation would fail with AUTH_REQUIRED.
        await p.completeExecution({
          executionId: execId,
          status: "waiting_approval",
          output: `Waiting for approval: ${approval.toolName}`,
          duration: Date.now() - startTime,
          tokenUsage,
          toolIdsUsed: usedTools,
        });
        // WAITING_APPROVAL → notification: tell a human, for real, and record
        // the delivery in the trace and the audit table.
        await notifyApprovalGate(ctx, p, {
          ownerId: args.ownerId,
          agentId,
          executionId: execId,
          approvalId,
          toolName: approval.toolName,
          reason: approval.reason,
          order,
        });
        return {
          status: "waiting_approval" as const,
          mode: live ? ("live" as const) : ("demo" as const),
          reasoning,
          plan: reasoning,
          steps: allSteps,
          approval,
          finalOutput: "",
          usedTools,
          tokenUsage,
          duration: Date.now() - startTime,
          executionId: execId,
        };
      }

      // ── Repeated tool failures must never be reported as a success ──
      // The model was given the actionable observation of a failed call and
      // asked for the SAME call again (a real Live run repeated an invalid
      // `web_search` call four times), while NO tool call of this run ever
      // succeeded: the final answer cannot have been grounded in a tool result.
      // Completing here is exactly the misleading "successful tool execution"
      // this guard removes — the run fails with the honest code instead.
      const repeatedFailures = [...failedCallsByTool.entries()].filter(
        ([, count]) => count >= REPEATED_TOOL_FAILURE_THRESHOLD,
      );
      if (successfulToolCalls === 0 && repeatedFailures.length > 0) {
        const [toolId, count] = repeatedFailures[0];
        throw new Error(
          `TOOL_EXECUTION_FAILED:The tool "${toolId}" failed ${count} times and no tool call succeeded, so this run's answer is not grounded in a tool result. Call the tool with its required arguments (or fix its configuration), then run again.`,
        );
      }

      // ── Complete ──
      if (finalOutput === "") finalOutput = "(no output produced)";
      // The run is no longer resumable: drop the captured state.
      if (p.savePendingState) await p.savePendingState(execId, undefined);
      await p.completeExecution({
        executionId: execId,
        status: "completed",
        output: finalOutput,
        duration: Date.now() - startTime,
        tokenUsage,
        toolIdsUsed: usedTools,
      });

      return {
        status: "completed" as const,
        mode: live ? ("live" as const) : ("demo" as const),
        reasoning,
        plan: reasoning,
        steps: allSteps,
        approval: null,
        finalOutput,
        usedTools,
        tokenUsage,
        duration: Date.now() - startTime,
        executionId: execId,
      };
    } catch (err) {
      // ── Failure: explicit status + error persisted ──
      const message = err instanceof Error ? err.message : String(err);
      const code = message.split(":")[0] || "EXECUTION_ERROR";
      // A failed run is never resumable.
      if (p.savePendingState) await p.savePendingState(execId, undefined);
      await p.completeExecution({
        executionId: execId,
        status: "failed",
        error: {
          code: /^[A-Z_]+$/.test(code) ? code : "EXECUTION_ERROR",
          message: message.slice(0, 500),
        },
      });
      throw err;
    }
}

/** Error codes the deployment API reports back to external callers. */
const ENGINE_ERROR_CODES = [
  "AUTH_REQUIRED",
  "INPUT_REQUIRED",
  "MAX_ITERATIONS",
  "NOT_FOUND",
  "VERSION_NOT_FOUND",
  "LLM_NOT_CONFIGURED",
  "LLM_AUTH",
  "LLM_RATE_LIMIT",
  "LLM_TIMEOUT",
  "LLM_NETWORK",
  "LLM_SERVER_ERROR",
  "LLM_BAD_RESPONSE",
  "LLM_KEY_INVALID_FORMAT",
  "LLM_BASE_URL_BLOCKED",
  "LLM_REDIRECT_BLOCKED",
  "LLM_CREDENTIAL_BLOCKED",
  "EXECUTION_CANCELLED",
  "SPEC_INVALID",
  "TOOL_NOT_FOUND",
  "TOOL_NOT_ENABLED",
  "TOOL_NOT_CONFIGURED",
  "TOOL_NOT_AUTHORIZED",
  "TOOL_EXECUTION_FAILED",
] as const;

/**
 * Extract the engine error code from a thrown message. Transport wrappers
 * ("Uncaught Error: SPEC_INVALID: …") must never turn a specific failure into a
 * generic one.
 */
function classifyEngineError(message: string): string {
  for (const code of ENGINE_ERROR_CODES) {
    if (message.includes(code)) return code;
  }
  return "EXECUTION_ERROR";
}

/** Codes that mean the deployment itself must be reconfigured. */
const FATAL_CONFIG_CODES = [
  "SPEC_INVALID",
  "TOOL_NOT_FOUND",
  "TOOL_NOT_ENABLED",
  "TOOL_NOT_CONFIGURED",
  "VERSION_NOT_FOUND",
];

/** Result shape of a deployment run (the external API contract). */
interface DeploymentRunResult {
  executionId: Id<"executions"> | null;
  agentId: Id<"agents">;
  agentVersion: number;
  status: "completed" | "waiting_approval" | "failed";
  mode: "demo" | "live";
  output: string | null;
  error: { code: string; message: string } | null;
  usedTools: string[];
}

/**
 * Deployment execution entry point — used by the public API and the webhook.
 *
 * Runs the SAME loop (`runAgentExecution`) with the pinned specification, the
 * deployment's mode and the owner resolved from the API key. Failures are
 * reported as a result object (the external contract expects `status: "failed"`
 * with a coded error) instead of a thrown transport error.
 */
export const runForDeployment = internalAction({
  args: {
    deploymentId: v.id("deployments"),
    agentId: v.id("agents"),
    agentVersion: v.number(),
    ownerId: v.string(),
    mode: v.union(v.literal("demo"), v.literal("live")),
    input: v.string(),
    origin: v.union(v.literal("api"), v.literal("webhook")),
    metadata: v.optional(v.string()),
    /** The deployment's pinned knowledge ids (read from the stored deployment). */
    knowledgeDocumentIds: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args): Promise<DeploymentRunResult> => {
    const p = ownerPersistence(ctx, {
      ownerId: args.ownerId,
      agentVersion: args.agentVersion,
      mode: args.mode,
      origin: args.origin,
      deploymentId: args.deploymentId,
      knowledgeDocumentIds: args.knowledgeDocumentIds,
    });

    const reportFailure = async (message: string): Promise<DeploymentRunResult> => {
      let code = classifyEngineError(message);
      let detail = message.replace(/^[A-Z_]+:/, "").trim();
      let executionId = p.lastExecutionId();
      if (executionId) {
        // The loop already persisted the failure: report exactly what is stored.
        const stored = (await ctx.runQuery(internal.enginePersistence.getExecution, {
          userId: args.ownerId,
          executionId,
        })) as { error?: { code?: string; message?: string } } | null;
        if (stored?.error?.code) code = stored.error.code;
        if (stored?.error?.message) detail = stored.error.message;
      } else {
        // The run failed before the loop could persist anything (e.g. Live Mode
        // selected without credentials). The external contract still requires an
        // execution record, so one is created and marked failed WITHOUT running
        // anything — never a silent mock and never an executable-looking run.
        try {
          executionId = await ctx.runMutation(internal.enginePersistence.createExecution, {
            userId: args.ownerId,
            agentId: args.agentId,
            agentVersion: args.agentVersion,
            input: args.input,
            mode: args.mode,
            deploymentId: args.deploymentId,
            origin: args.origin,
            metadata: args.metadata,
          });
          await ctx.runMutation(internal.enginePersistence.completeExecution, {
            userId: args.ownerId,
            executionId,
            status: "failed",
            error: { code, message: detail.slice(0, 500) },
          });
        } catch {
          executionId = null;
        }
      }
      await ctx.runMutation(internal.deployments.recordRunFailure, {
        deploymentId: args.deploymentId,
        code,
        message: detail,
        fatal: FATAL_CONFIG_CODES.includes(code),
      });
      return {
        executionId,
        agentId: args.agentId,
        agentVersion: args.agentVersion,
        status: "failed" as const,
        mode: args.mode,
        output: null,
        error: { code, message: detail.slice(0, 500) },
        usedTools: [] as string[],
      };
    };

    try {
      const result = await runAgentExecution(ctx, p, {
        agentId: args.agentId,
        input: args.input,
        ownerId: args.ownerId,
        origin: args.origin,
        deploymentId: args.deploymentId,
        modeOverride: args.mode,
        metadata: args.metadata,
      });
      return {
        executionId: result.executionId,
        agentId: args.agentId,
        agentVersion: args.agentVersion,
        status: result.status,
        mode: result.mode,
        output: result.status === "completed" ? result.finalOutput : null,
        error: null,
        usedTools: result.usedTools,
      };
    } catch (err) {
      return await reportFailure(err instanceof Error ? err.message : String(err));
    }
  },
});

/**
 * Scheduled execution entry point — the REAL trigger of the scheduler.
 *
 * The Convex cron (`convex/crons.ts` → `internal.schedules.tick`) claims every
 * due schedule and invokes this action, which runs the SAME loop
 * (`runAgentExecution`) as the Test Lab and the deployment API, pinned to the
 * agent version the schedule fired with. There is no second execution engine
 * and no separate tool resolution: only the identity source, the pinned
 * specification and the persistence target differ.
 */
export const runForSchedule = internalAction({
  args: {
    scheduleId: v.id("schedules"),
    agentId: v.id("agents"),
    agentVersion: v.number(),
    ownerId: v.string(),
    mode: v.union(v.literal("demo"), v.literal("live")),
    input: v.string(),
  },
  handler: async (ctx, args) => {
    const p = ownerPersistence(ctx, {
      ownerId: args.ownerId,
      agentVersion: args.agentVersion,
      mode: args.mode,
      origin: "schedule",
    });

    const record = async (
      status: string,
      executionId: Id<"executions"> | null,
      error?: string,
    ) => {
      await ctx.runMutation(internal.schedules.recordRun, {
        userId: args.ownerId,
        scheduleId: args.scheduleId,
        status,
        executionId: executionId ?? undefined,
        error,
      });
    };

    try {
      const result = await runAgentExecution(ctx, p, {
        agentId: args.agentId,
        input: args.input,
        ownerId: args.ownerId,
        origin: "schedule",
        modeOverride: args.mode,
      });
      await record(result.status, result.executionId);
      return {
        scheduleId: args.scheduleId,
        executionId: result.executionId,
        status: result.status,
        output: result.status === "completed" ? result.finalOutput : null,
      };
    } catch (err) {
      // The failure is persisted on the execution by the loop itself; the
      // schedule records the coded reason so the UI can show why it stopped
      // producing successful runs. Never a silent success.
      const message = err instanceof Error ? err.message : String(err);
      const code = classifyEngineError(message);
      await record("failed", p.lastExecutionId(), `${code}: ${message.replace(/^[A-Z_]+:/, "").trim().slice(0, 400)}`);
      return {
        scheduleId: args.scheduleId,
        executionId: p.lastExecutionId(),
        status: "failed" as const,
        error: { code, message: message.slice(0, 500) },
      };
    }
  },
});

/**
 * Resume an execution paused at an approval gate.
 * approved=true → execute the approved tool step and complete the run.
 * approved=false → terminate safely as cancelled.
 */
export const resumeAfterApproval = action({
  args: { executionId: v.id("executions"), approved: v.boolean() },
  handler: async (ctx, args) => {
    const userId = await requireUserId(ctx);
    const ownerId = String(userId);
    const { config: llmConfig } = await loadEffectiveConfig(ctx);
    // The resume path re-resolves the approved tool against the PINNED version,
    // so the registry has to be current here as well: same idempotent built-in
    // reconciliation any execution start performs (see ./seed), before tool
    // resolution and before the approval is re-authorized.
    await ctx.runMutation(internal.seed.reconcileBuiltinTools, {});

    const execution = (await ctx.runQuery(api.executions.get, {
      executionId: args.executionId,
    })) as Record<string, unknown> | null;
    if (!execution) throw new Error("NOT_FOUND:Execution not found.");

    // ── The execution's mode is IMMUTABLE ──
    // A run started in Live Mode resumes in Live Mode even if Settings were
    // flipped to Demo Mode while the gate was open (and vice versa). Deriving
    // the mode from current settings would silently change what the approved
    // side effect does — exactly the wrong thing to be "current" about.
    const executedMode: "demo" | "live" = execution.mode === "live" ? "live" : "demo";
    const live = executedMode === "live";
    // Live Mode still needs a usable credential to CONTINUE, and Demo Mode still
    // never touches the network, whatever Settings now say.
    if (live) assertLiveReady({ ...llmConfig, mode: "live" });

    if (execution.status !== "waiting_approval") {
      // A gate that already ran to completion is reported as the settled run:
      // approving it again must never execute the tool a second time.
      if (execution.status === "completed" && execution.pendingApprovalId) {
        return {
          status: "completed" as const,
          output: String(execution.output ?? ""),
          duplicate: true,
        };
      }
      // Another decision of the same gate is already claiming/executing the
      // approved tool right now: report the run instead of failing, so a
      // concurrent or retried approval is a no-op and never a second effect.
      if (execution.status === "running") {
        return { status: "running" as const, duplicate: true };
      }
      throw new Error("EXECUTION_ERROR:This execution is not waiting for approval.");
    }

    // ── Idempotency: claim the resume exactly once ──
    // The claim is a compare-and-set inside ONE Convex mutation, and mutations
    // are serializable, so it is atomic: the first approval (or webhook
    // delivery, or retry) wins and every duplicate becomes a no-op that reports
    // the run's real state. An approved tool can therefore never produce a
    // second side effect.
    const claim = (await ctx.runMutation(internal.enginePersistence.claimResume, {
      userId: ownerId,
      executionId: args.executionId,
    })) as { claimed: boolean };
    if (!claim.claimed) {
      const current = (await ctx.runQuery(api.executions.get, {
        executionId: args.executionId,
      })) as Record<string, unknown> | null;
      const status = String(current?.status ?? "unknown");
      if (status === "cancelled") {
        // The run was cancelled while the approval was being claimed: report the
        // settled run, never execute the approved tool.
        return { status: "cancelled" as const };
      }
      if (status === "completed") {
        // Duplicate approval of an already-resolved gate: same answer, no work.
        return {
          status: "completed" as const,
          output: String(current?.output ?? ""),
          duplicate: true,
        };
      }
      if (status === "running") {
        // Another approval of this gate is executing the tool right now.
        return { status: "running" as const, duplicate: true };
      }
      throw new Error("EXECUTION_ERROR:This execution is not waiting for approval.");
    }

    const steps = ((execution.steps as Array<Record<string, unknown>>) || []).sort(
      (a, b) => Number(a.order) - Number(b.order),
    );
    const pending = steps.find((s) => s.status === "awaiting-approval");

    if (!args.approved) {
      // ── Reject: safe termination ──
      if (pending?._id) {
        await ctx.runMutation(internal.enginePersistence.patchStep, {
          userId: ownerId,
          stepId: pending._id as never,
          status: "failed",
          approved: false,
          output: "Rejected by the user. Execution terminated safely.",
        });
      }
      if (execution.pendingApprovalId) {
        await ctx.runMutation(api.approvals.decide, {
          approvalId: execution.pendingApprovalId as never,
          approved: false,
        });
      }
      await ctx.runMutation(internal.enginePersistence.completeExecution, {
        userId: ownerId,
        executionId: args.executionId,
        status: "cancelled",
        output: "EXECUTION_CANCELLED:Cancelled: the requested action was rejected.",
      });
      return { status: "cancelled" as const };
    }

    // ── Approve ──
    if (!pending?.toolCall) {
      throw new Error("NOT_FOUND:No pending tool call found for this approval.");
    }
    const toolCall = pending.toolCall as { toolId: string; input?: unknown };

    // ── Gate validity: belongs to THIS execution, still pending, not expired ──
    const approvals = (await ctx.runQuery(api.approvals.listByExecution, {
      executionId: args.executionId,
    })) as Array<Record<string, unknown>>;
    const approval = execution.pendingApprovalId
      ? approvals.find((row) => String(row._id) === String(execution.pendingApprovalId))
      : undefined;
    if (!approval) {
      throw new Error("NOT_FOUND:This execution has no approval record to decide.");
    }
    if (approval.status !== "pending") {
      throw new Error("EXECUTION_ERROR:This approval has already been decided.");
    }
    if (Number(approval.expiresAt) <= Date.now()) {
      // An expired gate is closed, never silently approved.
      await ctx.runMutation(api.approvals.decide, {
        approvalId: approval._id as never,
        approved: false,
      });
      await ctx.runMutation(internal.enginePersistence.completeExecution, {
        userId: ownerId,
        executionId: args.executionId,
        status: "cancelled",
        output: "APPROVAL_EXPIRED:The approval gate expired before a decision was made.",
        error: { code: "APPROVAL_EXPIRED", message: "The approval gate expired." },
      });
      return { status: "cancelled" as const, error: "APPROVAL_EXPIRED" };
    }
    await ctx.runMutation(api.approvals.decide, {
      approvalId: approval._id as never,
      approved: true,
    });

    // ── Re-authorize against the PINNED version ──
    // Approval decides WHETHER a step may run; it never bypasses the permission
    // model. The tool is re-resolved against the immutable version the run was
    // pinned to, so an edit made while the gate was open (tool removed,
    // permissions narrowed) changes the outcome instead of being ignored.
    const agentVersion = Number(execution.agentVersion || 1);
    const agentId = execution.agentId as Id<"agents">;
    const p = sessionPersistence(ctx, ownerId);
    // ── Cancellation gate ──
    // Approval decides WHETHER a step may run; cancellation decides that it must
    // not. If the run was cancelled while the gate was being decided, no
    // approved side effect executes.
    if (p.isCancelled && (await p.isCancelled(args.executionId))) {
      return { status: "cancelled" as const };
    }
    const agent = await p.getAgent(agentId, agentVersion);
    if (!agent) {
      throw new Error("VERSION_NOT_FOUND:The pinned agent version is no longer available.");
    }
    const registry = await loadRegistry(ctx);
    const compiled = compileSpecification(toSpecificationInput(agent), {
      registry,
      liveMode: live,
    });
    if (!compiled.ok || !compiled.config) {
      const code = compiled.errorCode ?? "SPEC_INVALID";
      throw new Error(
        `${code}:${compiled.errors.join(" ") || "Agent configuration is invalid."}`,
      );
    }
    const rc = compiled.config;
    const binding = rc.tools.find((t) => t.toolId === String(toolCall.toolId).toLowerCase());
    /** Record a refusal on the trace + the execution (caller then throws). */
    const writeRefusal = async (reason: string): Promise<void> => {
      await ctx.runMutation(internal.enginePersistence.patchStep, {
        userId: ownerId,
        stepId: pending._id as never,
        status: "failed",
        approved: false,
        output: `TOOL_NOT_AUTHORIZED: ${reason}`,
      });
      await ctx.runMutation(internal.enginePersistence.completeExecution, {
        userId: ownerId,
        executionId: args.executionId,
        status: "failed",
        output: `TOOL_NOT_AUTHORIZED: ${reason}`,
        error: { code: "TOOL_NOT_AUTHORIZED", message: reason.slice(0, 500) },
      });
    };
    if (!binding) {
      const reason = `Tool "${toolCall.toolId}" is no longer part of the pinned agent configuration.`;
      await writeRefusal(reason);
      throw new Error(`TOOL_NOT_AUTHORIZED: ${reason}`);
    }
    if (binding.authorized === false) {
      const reason =
        binding.authorizationReason ||
        "The tool is no longer permitted by the agent's permission mode.";
      await writeRefusal(reason);
      throw new Error(`TOOL_NOT_AUTHORIZED: ${reason}`);
    }

    // ── Execute the approved tool EXACTLY ONCE ──
    // The SAME resolver every other tool call goes through: permission decision,
    // real executor, HTTP policy, schedule hook. `approvedOnce` only stops it
    // re-opening the gate a human just decided.
    const outcome = await resolveToolStep(
      {
        type: "tool_call",
        name: binding.name,
        description: "Approved by a human",
        toolId: binding.toolId,
        toolInput: toolCall.input,
        requiresApproval: true,
      },
      rc,
      live,
      {
        ...(p.createSchedule
          ? {
              createSchedule: (input: { schedule: string; task: string; origin?: string }) =>
                p.createSchedule!({ ...input, agentId, mode: live ? "live" : "demo" }),
            }
          : {}),
        // The approved side effect obeys the same cancellation checkpoint every
        // other tool execution goes through.
        ...(p.isCancelled ? { isCancelled: () => p.isCancelled!(args.executionId) } : {}),
      },
      { approvedOnce: true },
    );
    const approvedSteps = outcome.steps;
    const failed = approvedSteps.some((s) => s.type === "error");
    const approvedOutput = approvedSteps
      .filter((s) => s.output !== undefined)
      .map((s) => String(s.output))
      .join("\n\n");

    // The gate step becomes the settled call; the tool_call/observation steps of
    // the approved call are appended to the SAME trace.
    let order = steps.reduce((max, s) => Math.max(max, Number(s.order) + 1), 0);
    await ctx.runMutation(internal.enginePersistence.patchStep, {
      userId: ownerId,
      stepId: pending._id as never,
      status: failed ? "failed" : "completed",
      approved: true,
      output: approvedOutput || "Executed.",
    });
    for (const step of approvedSteps) {
      await ctx.runMutation(internal.enginePersistence.addStep, {
        userId: ownerId,
        executionId: args.executionId,
        order: order++,
        type: step.type,
        name: step.name,
        status: step.type === "error" ? "failed" : "completed",
        input: (step.toolInput as never) ?? undefined,
        output: (step.output as never) ?? undefined,
        toolCall: step.toolId
          ? {
              toolId: step.toolId,
              toolName: binding.name,
              input: (step.toolInput as never) ?? {},
              output: (step.output as never) ?? null,
            }
          : undefined,
        requiresApproval: false,
        approved: false,
      });
    }

    // ── Continue the agent loop ──
    // The whole point of the gate: after the approved tool runs, its observation
    // goes back to the model, which takes the NEXT turn — exactly like a tool
    // that never needed approval. The run only ends when the model stops asking
    // for tools.
    const state = (execution.pendingState ?? null) as PersistedRunState | null;
    if (!state || !state.pending) {
      // A gate opened before the run state was captured has no conversation to
      // continue. Report the approved result instead of fabricating a model turn.
      const summary = failed
        ? `Approved action failed: ${approvedOutput}`
        : `Approved action executed. Result: ${approvedOutput.slice(0, 400)}`;
      await ctx.runMutation(internal.enginePersistence.completeExecution, {
        userId: ownerId,
        executionId: args.executionId,
        status: failed ? "failed" : "completed",
        output: summary,
        error: failed
          ? { code: "TOOL_FAILED", message: approvedOutput.slice(0, 500) }
          : undefined,
      });
      return { status: failed ? ("failed" as const) : ("completed" as const), output: summary };
    }

    const observation =
      approvedSteps
        .filter((s) => s.type === "observation")
        .map((s) => String(s.output))
        .join("\n\n") || `The tool "${binding.toolId}" produced no observation.`;
    const messages: ChatMessage[] = [
      ...state.messages,
      // The SAME tool_call id the model used, so the exchange stays valid across
      // the pause — however long the human took.
      ...toolExchangeMessages(state.pendingRaw, [{ call: state.pending, observation }]),
    ];

    const resumed = await runAgentExecution(
      ctx,
      p,
      {
        agentId,
        input: String(execution.input ?? ""),
        ownerId,
        origin: (execution.origin as RunArgs["origin"]) ?? "test-lab",
        deploymentId: execution.deploymentId as Id<"deployments"> | undefined,
      },
      {
        executionId: args.executionId,
        agentVersion,
        mode: executedMode,
        messages,
        // Counters continue, so the iteration budget is shared by the whole run.
        iterations: Number(state.iterations ?? 0),
        order,
        usedTools: [...(state.usedTools ?? []), binding.toolId],
        tokenUsage: state.tokenUsage ?? { prompt: 0, completion: 0, total: 0 },
      },
    );

    return {
      status: resumed.status,
      output:
        resumed.status === "completed" ? resumed.finalOutput : "Waiting for another approval.",
      executionId: args.executionId,
    };
  },
});

/** Cancel a queued/running/waiting execution. */
export const cancelExecution = action({
  args: { executionId: v.id("executions") },
  handler: async (ctx, args) => {
    // Authorization: executions.get returns null for executions owned by
    // another user, so a foreign ID can neither be read nor cancelled.
    const userId = await requireUserId(ctx);
    const execution = (await ctx.runQuery(api.executions.get, {
      executionId: args.executionId,
    })) as Record<string, unknown> | null;    if (!execution) throw new Error("NOT_FOUND:Execution not found.");
    if (["completed", "failed", "cancelled"].includes(String(execution.status))) {
      throw new Error("EXECUTION_ERROR:This execution has already finished.");
    }    await ctx.runMutation(internal.enginePersistence.completeExecution, {
      userId: String(userId),
      executionId: args.executionId,
      status: "cancelled",
      output: "EXECUTION_CANCELLED:Cancelled by the user.",
    });
    return { status: "cancelled" as const };
  },
});
