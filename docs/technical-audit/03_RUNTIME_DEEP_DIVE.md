# 03 — Runtime Deep Dive

`src/convex/runtime.ts` is the single execution engine (1801 lines). This document
walks the exact lifecycle. Function names and constants below are from source.

## 1. Entry points

| Export | Line | Caller |
|---|---|---|
| `executeAgent` | 593 | Test Lab (session identity) |
| `runAgentExecution` | 637 | internal, shared by all origins |
| `runForDeployment` | 1275 | public API / webhook |
| `runForSchedule` | 1390 | Convex cron (`schedules.tick`) |
| `resumeAfterApproval` | 1458 | approval decision |
| `cancelExecution` | 1783 | Test Lab cancel |

Every origin funnels into the one loop; only `origin`, owner source, and the
persistence gateway differ.

## 2. Pre-flight (before any model call)

1. **Registry reconciliation** — the runtime runs
   `internal.seed.reconcileBuiltinTools` at the start of an execution, *before*
   tool resolution, so a run never sees stale built-in rows.
2. **Specification source** — a session run compiles the agent's current
   specification; a deployment/schedule run compiles the **pinned**
   `agentVersion` snapshot.
3. **Compile** — the exact same chain the Studio uses: Validation → Tool
   Dependency Resolution → Compiler (`compileSpecification`). A config that fails
   to compile aborts as a fatal config error (`FATAL_CONFIG_CODES`: `SPEC_INVALID`,
   `TOOL_NOT_FOUND`, `TOOL_NOT_ENABLED`, `TOOL_NOT_CONFIGURED`,
   `VERSION_NOT_FOUND`).
4. **Knowledge corpus** — `loadKnowledgeCorpus(ctx, agentId, ownerId,
   pinnedDocumentIds?)` loads retrievable chunks. Deep runs pass the deployment's
   pinned knowledge document ids.

## 3. The loop

Constants: `DEFAULT_MAX_ITERATIONS = 12`, `DEFAULT_STEP_TIMEOUT_MS = 60000`
(from `compiler.ts`). `REPEATED_TOOL_FAILURE_THRESHOLD = 2` in `runtime.ts`.

```mermaid
flowchart TD
  M[Model turn: chatCompletion] --> P{Response shape}
  P -->|native tool_calls| T[Execute tools via toolExchangeMessages]
  P -->|JSON plan with steps| S[Run plan.steps]
  P -->|JSON plan with single toolId| O[Run one tool]
  P -->|free-form text| F[Final answer]
  T --> M
  S --> M
  O --> M
  F --> SER[serializeFinalOutput]
```

Per model turn the runtime calls
`chatCompletion(llmConfig, messages, { temperature, maxTokens, tools: toolDefinitions })`.
Before parsing, `validateToolMessageContract` runs and, when it fails,
`repairToolMessageContract` fixes the message list. Assistant content is parsed
as JSON (`stripCodeFence` fallback); an unparseable reply is treated as a
free-form final answer.

Response branches:

- **Demo single-turn short-circuit** — a demo run with no tools completes in one
  turn (labelled).
- **Native `tool_calls`** — the provider's structured calls are executed and
  observations are appended as proper tool messages (`toolExchangeMessages`,
  `tool_call_id` preserved).
- **JSON plan with `plan.steps`** — each step runs; the loop requires an *answered*
  observation before the final answer (Demo keeps a labelled single-turn result).
- **JSON plan with a single `plan.toolId`** — one tool is executed.

## 4. Resolving one tool call (`resolveToolStep`)

Order of checks (first refusal wins):

1. **Declared tool** — the tool must be in the compiled binding set.
2. **Permission** — `binding.authorized === false` refuses with
   `TOOL_NOT_AUTHORIZED` (permissions mode vs. tool scopes, `permissions.ts`).
3. **Scheduler approval gate** — the `scheduler` tool requires human approval by
   default (`schedulerRequiresApproval()`, default `true`).
4. **Approval gate** — a tool flagged `requiresApproval` or listed in the agent's
   approval rules pauses the run (see §5).
5. **Argument validation** — `toolArgumentViolation` (`toolSchema.ts`) rejects a
   call whose required arguments are missing (e.g. empty `web_search` args)
   *before* execution.
6. **Real scheduler hook (live)** — the scheduler tool persists a real schedule.
7. **Execute** — `getExecutor(binding.executor)` then
   `runTool(executor, input, ctx, binding.maxRetries ?? 1)`.

On success the runtime appends a `tool_call` step and an `observation` step
(output rendered via `JSON.stringify(…, null, 2)`).

On failure it appends error + observation steps through
`failedCallSteps({ name, description, toolId, toolInput, output })`. The error
code is `TOOL_TIMEOUT` if the message matches `/timed out|timeout/i`, otherwise
`TOOL_FAILED`. `usedTool` is `null` for every failure — a failed call is never
recorded as a used tool.

```mermaid
flowchart LR
  C[tool call] --> D{declared?} -->|no| R1[refuse]
  D -->|yes| A{authorized?} -->|no| R2[TOOL_NOT_AUTHORIZED]
  A -->|yes| S{scheduler gate?} --> G{approval?}
  G -->|yes| PAUSE[pause + approval]
  G -->|no| V{args valid?} -->|no| R3[TOOL_ARGUMENTS_INVALID]
  V -->|yes| E[executor] --> OK[tool_call + observation] 
  E --> FAIL[error + observation, usedTool=null]
```

## 5. Approval pause and resume

When a gate pauses the run:

- the full loop state is serialized to `PersistedRunState`
  (`messages`, `iterations`, `order`, `usedTools`, `tokenUsage`, `pending`,
  `pendingRaw`) and written by `savePendingState`;
- an `approvals` row is created (`createApproval`) with `expiresAt`;
- the execution is completed with status `waiting_approval`;
- `notifyApprovalGate` delivers a signed webhook (never throws).

`resumeAfterApproval` (line 1458):

- re-runs registry reconciliation;
- the run **mode is immutable** — it is read from `execution.mode`, not recomputed;
- duplicate handling: an already-completed or already-running execution answers as
  a duplicate (no second resume);
- `claimResume` performs a compare-and-set so the resume happens **exactly once**;
- reject path → execution `cancelled`;
- approve path → gate validity is checked (belongs to this execution, still
  pending, not expired), then `api.approvals.decide`;
- the tool is **re-authorized against the PINNED version**; a write refusal yields
  `TOOL_NOT_AUTHORIZED`;
- the tool executes once with `approvedOnce: true`;
- the loop continues via `runAgentExecution` with the resumed state (iterations
  are shared, not reset).

## 6. Final output

- Final answer is produced in one of three call sites (imported lines 922, 1022,
  1078–1079) and passed through `serializeFinalOutput` (`lib/agent/finalOutput.ts`).
  This is the fix for the historical `[object Object]` bug: a non-string final
  value is serialized deterministically instead of being string-coerced.
- `if (finalOutput === "") finalOutput = "(no output produced)"`.

## 7. Failure handling and termination

- **Repeated tool failure guard** — after `REPEATED_TOOL_FAILURE_THRESHOLD = 2`
  failures of the same tool the loop throws
  `TOOL_EXECUTION_FAILED:The tool "<id>" failed <n> times…` rather than looping to
  the iteration cap.
- **Iteration cap** — the loop stops at max iterations.
- **Timeout** — a tool call is wrapped in `withTimeout(p, ms, label)`; the timeout
  message feeds the `TOOL_TIMEOUT` classification.
- **Stale running recovery** — `executions.recoverStale` closes a run stuck in
  `running` for `STALE_RUNNING_MS = 15 * 60 * 1000` as `EXECUTION_TIMEOUT`
  (idempotent; never resumes an interrupted side effect).
- **Cancellation** — `cancelExecution` (line 1783) sets a cancelled status;
  the run observes it.
- **Catch** — any uncaught error persists the execution as `failed` and rethrows.

## 8. Error taxonomy

`ENGINE_ERROR_CODES` + `classifyEngineError` map runtime errors to stable codes;
`FATAL_CONFIG_CODES` are the compile-time failures that stop a run before the
first model call. (Discrepancy: several LLM codes thrown by `llm.ts` are absent
from the client-facing `AGENT_ERROR_CODES`; see doc 16, TD-01.)

## 9. Persistence

Every mutation goes through the persistence gateway so session and owner runs
share one code path:

- `runtimePersistence.ts` exposes `sessionPersistence` and `ownerPersistence`
  (owner from API key/schedule, re-checked per row).
- `enginePersistence.ts` is the internal gateway: `ownerSettings`,
  `getAgentForOwner`, `pinnedAgentForOwner`, `agentVersionId`, `createExecution`,
  `savePendingState`, `versionExists`, `completeExecution`, `addStep`,
  `patchStep`, `createApproval`, `getExecution`, `deploymentForOwner`.

## 10. Version pinning

- Deployment runs compile the deployment's pinned `agentVersion` and pin
  `knowledgeDocumentIds`.
- Scheduled runs pass `schedule.agentVersion` (pinned at `schedules.tick`).
- Session (Test Lab) runs compile the agent's current specification.
- `executions.create` clamps the requested `agentVersion` to
  `<= agent.version`, so a client cannot request a nonexistent future version.

## 11. Public API and scheduled execution

- `runForDeployment` is invoked by `publicApi.dispatch` after `authorize`
  (hash lookup, revoked/scope checks, deployment owner) and per-owner rate limits.
- `runForSchedule` is invoked by the cron `schedules.tick` (5-minute interval),
  which claims due schedules atomically and pins the version.
