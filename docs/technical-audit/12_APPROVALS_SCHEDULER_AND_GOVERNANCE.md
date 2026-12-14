# 12 — Approvals, Scheduler, and Governance

## Part A — Approvals

Source: `src/convex/approvals.ts`, `runtime.ts` (gate + resume),
`executions.ts` (`claimResume`), `runtimeNotify.ts`,
`src/lib/agent/approvalNotify.ts`.

### Creation and state

- A run pauses when a tool is flagged `requiresApproval`, or listed in the agent's
  approval rules, or is the Scheduler tool (runtime gate, default on).
- The pause persists the full loop state (`PersistedRunState`:
  `messages`, `iterations`, `order`, `usedTools`, `tokenUsage`, `pending`,
  `pendingRaw`) via `savePendingState`, creates an `approvals` row
  (`createApproval`), completes the execution as `waiting_approval`, and calls
  `notifyApprovalGate`.
- Gate states: `pending | approved | rejected | expired`.
- `expiresAt` is set from `approvalTtlMs` (default **24h**, override
  `AGENTAIER_APPROVAL_TTL_MS`).

### Decisions and idempotency

- `approvals.decide` refuses a non-pending or expired gate.
- `claimResume` is a compare-and-set: a resume happens **exactly once**.
- Resume duplicate handling: a `completed` or `running` execution answers as a
  duplicate (no second execution).
- Reject path → execution `cancelled`.
- Approve path → gate validity (belongs to this execution, pending, not expired) →
  `decide` → re-authorize the tool against the **pinned** version (write refusal →
  `TOOL_NOT_AUTHORIZED`) → execute once with `approvedOnce: true` → continue the
  loop with the resumed state (iterations shared).
- Mode is **immutable** across the pause (`execution.mode`).

### Expiry

- `approvals.expireDue` closes an unpaused-forever gate and its execution as
  `cancelled` with `APPROVAL_EXPIRED`.

### Notifications

- `resolveNotificationTarget` uses the owner vault first, falling back to
  `AGENTAIER_APPROVAL_WEBHOOK_URL`.
- `lib/agent/approvalNotify.ts`: event `approval.required`, idempotency key
  `approval:<executionId>:<approvalId>`, headers `x-agentai-er-event`,
  `x-agentai-er-idempotency-key`, `x-agentai-er-signature`
  (HMAC `sha256=<hex>` via `secretVault.signPayload`). Delivery never throws.
- `approvalNotifications.beginDelivery` is idempotent per approval: a duplicate is
  refused unless the previous status was `failed`, in which case it retries with
  `attempts + 1`. `finishDelivery` records the outcome; audit rows store
  `targetHost` **only**.

Status: IMPLEMENTED + TESTED (`p0Hardening.e2e.test.ts`,
`approvalNotification.e2e.test.ts`, probe suite).

## Part B — Scheduler

Source: `src/convex/schedules.ts`, `src/convex/crons.ts`,
`src/lib/agent/schedulerPolicy.ts`.

### Mechanism

- Real Convex cron jobs (`crons.ts`):
  - `agentai-due-schedules` → `schedules.tick`
  - `agentai-expired-approvals` → `approvals.expireDue`
  - `agentai-stuck-executions` → `executions.recoverStale`
- **Interval: 5 minutes each.** Source comments say "Every minute"; the code says
  `{ minutes: 5 }`. This is a documented discrepancy (TD-03): a due schedule can
  start up to ~5 minutes late.

### Claiming and duplicate prevention

- `schedules.tick` claims due rows **atomically** (advancing `nextRunAt`) before
  dispatching `ctx.scheduler.runAfter(0, internal.runtime.runForSchedule, { …,
  agentVersion: schedule.agentVersion })`.
- The version is **pinned** at tick time.
- There is no client-side timer and no second engine.

### Cadence

- `parseCadence` accepts `every N minutes`, `hourly`, `daily HH:MM`, and cron
  `M H * * *`.
- Minimum cadence: `SCHEDULE_MIN_CADENCE_MINUTES = 15` (env
  `AGENTAIER_MIN_SCHEDULE_MINUTES` can only make it stricter, never weaker).
- `cadenceRefusalMessage` is the human-readable refusal.

### Cost-amplification guards

| Guard | Value |
|---|---|
| Minimum schedule cadence | 15 minutes |
| Max schedules per user | 25 |
| Max scheduled runs / user / hour | 120 |
| Max API runs / owner / minute | 60 |
| Max total runs / owner / hour | 600 |
| Schedule recursion (a scheduled run creating schedules) | refused by default → `SCHEDULER_RECURSION_REFUSED` |
| Scheduler tool requires approval | default **true** (`schedulerRequiresApproval`) |

`scheduleCapMessage` is the coded refusal when the schedule cap is reached.

### Stale recovery

- `STALE_RUNNING_MS = 15 * 60 * 1000`; `executions.recoverStale` closes a run stuck
  in `running` as `EXECUTION_TIMEOUT`. Idempotent and never resumes an interrupted
  side effect.

Status: IMPLEMENTED + TESTED (mutations tested with an explicit `now`). The hosted
cron itself is NOT directly observed (NOT VERIFIED).

## Part C — Governance

### Permissions

- `permissions.ts`: `MODE_RANK` and `SCOPE_RANK`; `isToolAuthorized(mode, scopes)`
  decides whether an agent's permission mode authorizes a tool's scopes.
- Modes: `read-only | read-create | read-modify | full-access`.
- The compiler bakes the decision into each `RuntimeToolBinding`
  (`authorized`, `authorizationReason`); the runtime refuses an unauthorized call
  with `TOOL_NOT_AUTHORIZED`.

### Approval gates

- Scheduler default-approval, per-tool approval, and spec-declared approval rules
  all funnel through the same runtime gate.

### Deployment pinning

- A deployment pins `agentVersion` and `knowledgeDocumentIds`; a run compiles the
  pinned snapshot.

### Execution trace

- Every step is persisted (`executionSteps`): model turns, tool calls,
  observations, approval steps, with `order`, `type`, and `status`.
- `toolIdsUsed` is recorded on the execution; failed calls set `usedTool: null`.

### Policy enforcement summary

| Policy | Enforced by |
|---|---|
| Permission mode vs. tool scopes | `permissions.isToolAuthorized` + runtime |
| Tool argument contract | `toolSchema.toolArgumentViolation` |
| Write-method control | `urlSafety` + `httpExecutor` |
| Cost guards | `schedulerPolicy` + `rateLimits` |
| Human sign-off | `approvals` + runtime gate |
| Version authority | `deployments` / `schedules` pinning |
