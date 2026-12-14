# 02 — System Architecture

This document reconstructs the architecture from source. Every layer below exists
in the repository; nothing is inferred from UI labels. Status labels follow
`01_EXECUTIVE_TECHNICAL_AUDIT.md`.

## 1. High-level shape

AgentAIer is a single-page React/Vite frontend over one Convex deployment. There
is exactly **one execution engine** (`src/convex/runtime.ts`). Callers differ only
in (a) where identity comes from, (b) where the specification comes from, and
(c) which persistence gateway is used.

```mermaid
flowchart TD
  UI[React 19 + Vite SPA] -->|queries / mutations / actions| CONVEX[Convex deployment]
  UI -->|Convex Auth session| CONVEX

  subgraph CONVEX
    AUTH[Auth: emailOtp + customJwt\nauth.ts / auth.config.ts]
    ARCH[Architect\ narchitect.ts]
    FEAS[Feasibility gate\nlib/agent/feasibility.ts]
    SPEC[AgentSpecification\nlib/agent/spec.ts]
    NORM[Normalization\nnormalize.ts]
    VAL[Validation\nvalidation.ts]
    RES[Tool Dependency Resolution\nresolution.ts]
    COMP[Compiler -> RuntimeConfig\ncompiler.ts]
    RT[Runtime loop\nruntime.ts]
    LLM[LLM provider seam\nllm.ts / llmConfig.ts]
    REG[Tool Registry\nregistry.ts / seed.ts]
    EXE[Executors\nlib/agent/executors.ts]
    KB[Knowledge corpus\nknowledge.ts / lib/agent/knowledge.ts]
    APR[Approvals\napprovals.ts / runtime.ts]
    CRT[Crons: schedules / approvals / stale\ncrons.ts]
    API[Public HTTP API\nhttp.ts / publicApi.ts]
    DB[(Convex tables\nschema.ts)]
  end

  ARCH --> FEAS --> SPEC --> NORM --> VAL --> RES --> COMP --> RT
  RT --> LLM
  RT --> REG
  RT --> EXE
  RT --> KB
  RT --> APR
  RT --> DB
  CRT --> RT
  API --> RT
  AUTH --> ARCH
  AUTH --> RT
  VAL --> DB
  RES --> REG
```

## 2. Layer-by-layer

Each subsystem lists PURPOSE / SOURCE FILES / ENTRY POINTS / INPUTS / OUTPUTS /
DEPENDENCIES / PERSISTENCE / SECURITY BOUNDARY / TESTS / KNOWN LIMITATIONS.

### 2.1 Frontend (React SPA)

- **PURPOSE** — collect user intent, render agents/specs/executions, drive auth.
- **SOURCE FILES** — `src/main.tsx`, `src/App.tsx` (route table), `src/pages/*`
  (`Landing`, `Dashboard`, `CreateAgent`, `AgentStudio`, `TestLab`, `Tools`,
  `Settings`, `Auth`, `NotFound`), `src/components/*` (`DeployPanel`,
  `SchedulePanel`, `AppSidebar`, `RequireAuth`), `src/hooks/use-auth.ts`,
  `src/lib/i18n.tsx`.
- **ENTRY POINTS** — router routes; every backend call is a Convex
  query/mutation/action (`api.agents.*`, `api.architect.*`, `api.runtime.*`, …).
- **INPUTS** — user form input, Convex reactive subscriptions.
- **OUTPUTS** — Convex calls; rendered UI.
- **DEPENDENCIES** — React 19, react-router ^7.10, @convex-dev/auth, Convex
  React client, shadcn/ui + Tailwind 4, framer-motion.
- **PERSISTENCE** — none direct; all state lives in Convex.
- **SECURITY BOUNDARY** — the browser is untrusted. No authorization decision is
  made here; the client never supplies `userId`/`ownerId`.
- **TESTS** — none for the SPA (no component test suite).
- **KNOWN LIMITATIONS** — no frontend unit/e2e tests; UI behavior is asserted only
  indirectly through Convex function tests.

### 2.2 Authentication

- **PURPOSE** — establish a verified identity for the Convex request context.
- **SOURCE FILES** — `src/convex/auth.ts`, `src/convex/auth.config.ts`,
  `src/convex/auth/emailOtp.ts`, `src/hooks/use-auth.ts`.
- **ENTRY POINTS** — `auth.addHttpRoutes(http)`; `auth.signIn` with provider
  `email-otp`; federated `customJwt` provider.
- **INPUTS** — email address + 6-digit OTP; or a federated OIDC/JWT from the
  Freebuff issuer.
- **OUTPUTS** — a Convex Auth identity (`ctx.auth.getUserIdentity()`).
- **DEPENDENCIES** — `@convex-dev/auth`, `VLY_EMAIL_API_KEY` (OTP send),
  `VLY_CONVEX_AUTH_ISSUER`/`JWKS` (federated verification).
- **PERSISTENCE** — `@convex-dev/auth` tables (`authTables`) + `users`.
- **SECURITY BOUNDARY** — the identity is server-derived. See doc 11.
- **TESTS** — indirect (`authz.test.ts` exercises the authorization contract;
  no OTP-delivery test).
- **KNOWN LIMITATIONS** — real OTP delivery and federated login NOT VERIFIED here
  (no browser session, no email key observed).

### 2.3 Architect (intent → specification)

- **PURPOSE** — turn a natural-language request into an `AgentSpecification`,
  with a deterministic feasibility gate before any LLM call.
- **SOURCE FILES** — `src/convex/architect.ts`, `src/convex/demo.ts`
  (deterministic fallback), `src/lib/agent/normalize.ts`, `feasibility.ts`,
  `resolution.ts` (`dropUnresolvedToolReferences`).
- **ENTRY POINTS** — actions `architect.analyzeIntent`,
  `architect.generateSpecification`, `architect.validateAndCompile`.
- **INPUTS** — prompt/goal/domain/role/request/userAnswers.
- **OUTPUTS** — intent analysis, `AgentSpecification`, `droppedTools`,
  feasibility classification, mode.
- **DEPENDENCIES** — registry (`seed.seedTools`, `tools.list`), LLM seam
  (`llm.ts`), secret vault (`secretStore`/`secretVault`).
- **PERSISTENCE** — none (the caller persists the returned spec via
  `agents.create`).
- **SECURITY BOUNDARY** — `requireUserId(ctx)` first; owner config resolved from
  the session's vault. Live Mode never silently degrades to Demo.
- **TESTS** — `pipeline.e2e.test.ts`, `architectToolReferences.e2e.test.ts`,
  `v1Hardening.e2e.test.ts`.
- **KNOWN LIMITATIONS** — live LLM generation path NOT VERIFIED (scripted provider
  only); feasibility is capability/keyword driven, not semantic.

### 2.4 The engine pipeline (specification → executable config)

- **PURPOSE** — make an unrunnable agent fail deterministically *before* it runs.
- **SOURCE FILES** — `src/lib/agent/spec.ts`, `normalize.ts`, `validation.ts`,
  `resolution.ts`, `compiler.ts`, `readiness.ts`, `permissions.ts`.
- **ENTRY POINTS** — `normalizeToSpecification()`, `validateSpecification()`,
  `resolveToolDependencies()`, `compileSpecification()`.
- **INPUTS** — a persisted agent document or generated spec; the registry.
- **OUTPUTS** — `ValidationResult`, `ToolDependencyResolution`, `RuntimeConfig`.
- **DEPENDENCIES** — pure modules (no Convex, no network) — shared verbatim by the
  frontend, the backend actions, and the runtime.
- **PERSISTENCE** — none.
- **SECURITY BOUNDARY** — pure computation over data; no I/O.
- **TESTS** — `engine.test.ts`, `scenarios.test.ts`, `toolResolution.test.ts`,
  `pipeline.e2e.test.ts`.
- **KNOWN LIMITATIONS** — `validation.ts` also emits error codes that are not all
  present in the client-facing `AGENT_ERROR_CODES` list (doc 16, TD-01).

### 2.5 Runtime

- **PURPOSE** — execute a compiled config as a real tool-calling loop and persist
  an ordered trace.
- **SOURCE FILES** — `src/convex/runtime.ts` (1801 lines; the only engine),
  `runtimePersistence.ts`, `runtimeContext.ts`, `enginePersistence.ts`,
  `executions.ts`.
- **ENTRY POINTS** — `executeAgent` (session), `runAgentExecution`,
  `runForDeployment`, `runForSchedule`, `resumeAfterApproval`, `cancelExecution`.
- **INPUTS** — compiled config (from the pinned spec), owner identity, input
  payload, mode (demo|live).
- **OUTPUTS** — `executions` row, `executionSteps` rows, `approvals` row,
  final output.
- **DEPENDENCIES** — `llm.ts`, `executors.ts`, `knowledge.ts`, `approvals.ts`,
  `toolMessages.ts`, `toolSchema.ts`, `errors.ts`, `seed.ts`.
- **PERSISTENCE** — via the persistence gateway (owner vs session) — see 2.12.
- **SECURITY BOUNDARY** — tool side effects go through
  `guardedHttpRequest()`; approvals are re-authorized against the pinned version.
- **TESTS** — `agentLoop.e2e.test.ts`, `p0Hardening.e2e.test.ts`,
  `v1Hardening.e2e.test.ts`, `finalOutputSerialization.e2e.test.ts`, plus the
  probe suite.
- **KNOWN LIMITATIONS** — synchronous, in-action execution (TD-07); see doc 03.

### 2.6 LLM provider layer

- **PURPOSE** — one OpenAI-compatible transport seam.
- **SOURCE FILES** — `src/convex/llm.ts` ("use node"), `llmConfig.ts`,
  `llmtypes.ts`, `normalizeApiKey.ts`.
- **ENTRY POINTS** — `chatCompletion`, `testConnection`, `testConnectionForOwner`,
  `resolveConfig`, `assertLiveReady`.
- **INPUTS** — messages, options, resolved config (base URL, key, model).
- **OUTPUTS** — assistant content and/or native `tool_calls`.
- **DEPENDENCIES** — `urlSafety.guardedHttpRequest`, secret vault.
- **PERSISTENCE** — none; credentials live in the vault/settings.
- **SECURITY BOUNDARY** — SSRF-checked base URL (`maxRedirects: 0`); platform
  credential never sent to a user-controlled endpoint.
- **TESTS** — scripted local provider in `toolResolution.test.ts`,
  `apiKeyHandling.e2e.test.ts`, `zz_audit_probe.test.ts` (opt-in smoke).
- **KNOWN LIMITATIONS** — real provider NOT VERIFIED (no credential).

### 2.7 Tool registry

- **PURPOSE** — canonical definitions of available tools; source of truth for
  capabilities.
- **SOURCE FILES** — `src/convex/seed.ts` (`TOOL_SEEDS`,
  `reconcileBuiltinTools`), `registry.ts`, `src/convex/tools.ts`.
- **ENTRY POINTS** — `seed.seedTools` (client), `seed.reconcileBuiltinTools`
  (internal), `tools.list/get/listInternal`.
- **INPUTS/OUTPUTS** — registry rows.
- **DEPENDENCIES** — the `tools` table.
- **PERSISTENCE** — `tools` table; reconciliation is additive-only.
- **SECURITY BOUNDARY** — `seedTools` requires auth; `reconcileBuiltinTools` is
  internal-only and cannot create/delete custom tools.
- **TESTS** — `registryReconciliation.e2e.test.ts`.
- **KNOWN LIMITATIONS** — see doc 07.

### 2.8 Executors

- **PURPOSE** — perform the actual tool side effect.
- **SOURCE FILES** — `src/lib/agent/executors.ts`.
- **ENTRY POINTS** — `getExecutor(id)`, `runTool(executor, input, ctx, maxRetries)`.
- **EXECUTORS** — `mock`, `http`, `web_search`, `scheduler`, `notify`.
- **SECURITY BOUNDARY** — `http` uses `guardedHttpRequest`; write methods gated.
- **TESTS** — `engine.test.ts`, `ssrf.e2e.test.ts`,
  `webSearchLiveProtocol.e2e.test.ts`.
- **KNOWN LIMITATIONS** — `getExecutor` falls back to `mock` for unknown ids
  (TD-09); `notify` is `live:false`.

### 2.9 Knowledge

- **PURPOSE** — agent-scoped document corpus retrieved and injected into context.
- **SOURCE FILES** — `src/lib/agent/knowledge.ts`,
  `src/convex/knowledge.ts`, `runtimeContext.loadKnowledgeCorpus`.
- **ENTRY POINTS** — `knowledge.uploadDocument`, `availability`,
  `listDocuments`, `deleteDocument`.
- **RETRIEVAL** — lexical (hashed term-frequency), not semantic. See doc 08.
- **TESTS** — `engine.test.ts`.
- **KNOWN LIMITATIONS** — PDF unsupported; lexical retrieval only.

### 2.10 Approvals

- **PURPOSE** — pause a run for human sign-off and resume exactly once.
- **SOURCE FILES** — `src/convex/approvals.ts`, `runtime.ts`,
  `executions.ts` (`claimResume`), `runtimeNotify.ts`,
  `src/lib/agent/approvalNotify.ts`.
- **TESTS** — `p0Hardening.e2e.test.ts`, `approvalNotification.e2e.test.ts`,
  `zz_audit_probe.test.ts`.
- **KNOWN LIMITATIONS** — notifications delivered to a local receiver only in
  tests.

### 2.11 Scheduler

- **PURPOSE** — recurring real runs through the same runtime.
- **SOURCE FILES** — `src/convex/schedules.ts`, `crons.ts`,
  `src/lib/agent/schedulerPolicy.ts`.
- **TESTS** — `p0Hardening.e2e.test.ts`, `zz_audit_probe.test.ts`.
- **KNOWN LIMITATIONS** — cron interval is 5 minutes vs. "every minute" comments
  (TD-03); hosted cron not directly observed.

### 2.12 Persistence gateway

- **PURPOSE** — keep owner-scoped and session-scoped writes on the same code path
  while re-checking ownership per row.
- **SOURCE FILES** — `src/convex/runtimePersistence.ts`,
  `enginePersistence.ts`, `executions.ts`.
- **SECURITY BOUNDARY** — every row write re-checks the owner derived from the API
  key/schedule, not from a field in the payload.
- **TESTS** — `p0SecurityRegression.e2e.test.ts`, `authz.test.ts`.

### 2.13 Public API / HTTP

- **PURPOSE** — run/inspect executions from outside the SPA.
- **SOURCE FILES** — `src/convex/http.ts`, `publicApi.ts`, `apiKeys.ts`,
  `deployments.ts`, `deploymentContext.ts`, `deploymentView.ts`,
  `agentPackages.ts`, `src/lib/agent/portable.ts`.
- **ROUTES** — `POST /v1/deployments/{id}/run`, `POST /v1/webhooks/{id}`,
  `GET /v1/executions/{id}`, `GET /v1/executions?executionId=`,
  `GET /v1/health`.
- **SECURITY BOUNDARY** — bearer API key (`agai_…`, SHA-256 hash lookup, scope
  `deployment:run`); per-owner rate limits.
- **TESTS** — `deployment.e2e.test.ts`, `p0SecurityRegression.e2e.test.ts`,
  `apiKeyHandling.e2e.test.ts`.
- **KNOWN LIMITATIONS** — see doc 13.

## 3. Data flow: creation vs execution

```mermaid
sequenceDiagram
  participant U as User
  participant A as Architect action
  participant S as Studio
  participant R as Runtime
  U->>A: prompt
  A->>A: feasibility (no LLM if unsupported)
  A->>A: LLM/demo -> spec -> normalize -> registry gate
  A-->>U: specification (+droppedTools)
  U->>S: save
  S->>S: agents.create (v1 snapshot)
  S->>R: test-lab execute (session owner)
  R->>R: compile pinned spec -> loop -> final output
  R-->>U: execution + step trace
```

## 4. What does NOT exist

Confirmed absent from source (do not document as architecture):

- No second execution engine.
- No Docker/local runtime (declared ROADMAP in `portable.ts`).
- No billing/team/multi-tenant tables.
- No semantic-embedding provider wired in (`embedText()` is local hashing).
- No real email sending (`notifyExecutor.live === false`).
