# 18 — Development History

Reconstructed from repository evidence (source, tests, and the test-suite names
that record the hardening waves). **No dates are invented** — commit history is not
available in this environment.

## 0. Hardening waves (evidenced by test-suite names)

| Wave | Evidence | Scope |
|---|---|---|
| P0 / P0.5 hardening | `p0Hardening.e2e.test.ts`, `p0SecurityRegression.e2e.test.ts` | approvals, scheduler guards, API-key auth, cross-user isolation |
| FINAL V1.0 hardening | `v1Hardening.e2e.test.ts` | feasibility, authorization, evaluation, document ownership |
| FINAL regression / micro-fix | `zz_audit_probe.test.ts`, the per-incident e2e suites | the four most recent runtime bug fixes |

## 1. Incidents and milestones

Each entry: PHASE · PROBLEM · ROOT CAUSE · FIX · FILES · TESTS · RESULT · REMAINING
LIMITATION.

### A. Web Search wrong backend endpoint
- **PHASE.** Runtime bug fix.
- **PROBLEM.** Valid topical queries returned `results: []` and were recorded as
  successful searches; the agent then reported it could not retrieve information.
- **ROOT CAUSE.** The executor used DuckDuckGo's *instant-answer* JSON API, which
  answers entity questions and returns an empty document for topical queries.
- **FIX.** Use the HTML results endpoint `https://html.duckduckgo.com/html/`; parse
  ranked anchors/snippets (`parseSearchResults`); unwrap redirect URLs
  (`unwrapSearchResultUrl`).
- **FILES.** `src/lib/agent/executors.ts`.
- **TESTS.** `webSearchLiveProtocol.e2e.test.ts` (5).
- **RESULT.** PASS; live-verified (real HTTPS, ranked results).
- **REMAINING.** Parser depends on DDG markup.

### B. Web Search result semantics
- **PHASE.** Runtime bug fix.
- **PROBLEM.** A zero-result search was reported as success; empty-argument calls
  reached the executor.
- **ROOT CAUSE.** Empty output treated as success; no pre-execution argument check.
- **FIX.** `WEB_SEARCH_NO_RESULTS` explicit failure; empty-args call rejected before
  execution (argument validation).
- **FILES.** `src/lib/agent/executors.ts`, `toolSchema.ts`.
- **TESTS.** `webSearchArguments.e2e.test.ts` (5).
- **RESULT.** PASS.
- **REMAINING.** None observed.

### C. Tool-call / observation loop
- **PHASE.** Runtime hardening.
- **PROBLEM.** Tool observations could be lost or malformed across turns; native
  `tool_calls` required a well-formed message sequence.
- **ROOT CAUSE.** No explicit contract validation/repair for tool messages.
- **FIX.** `toolMessages.ts` (`validateToolMessageContract` /
  `repairToolMessageContract`), `tool_call_id` preservation, `toolExchangeMessages`.
- **FILES.** `src/convex/runtime.ts`, `src/lib/agent/toolMessages.ts`.
- **TESTS.** `agentLoop.e2e.test.ts` (6), probe.
- **RESULT.** PASS.
- **REMAINING.** None observed.

### D. Final output serialization
- **PHASE.** Runtime bug fix.
- **PROBLEM.** A structured final answer rendered as `[object Object]`.
- **ROOT CAUSE.** Generic string coercion of a non-string final value.
- **FIX.** `serializeFinalOutput` used at all three final-output sites.
- **FILES.** `src/lib/agent/finalOutput.ts`, `src/convex/runtime.ts`.
- **TESTS.** `finalOutputSerialization.e2e.test.ts` (12).
- **RESULT.** PASS.
- **REMAINING.** None observed.

### E. Architect generated `document_analysis`
- **PHASE.** Architectural regression (resolved).
- **PROBLEM.** A persisted agent referenced a nonexistent `document_analysis` tool
  and could not run.
- **ROOT CAUSE.** A prompt instruction is not enforcement; the model modeled
  document analysis (a knowledge capability) as a tool; no post-generation
  validation existed.
- **FIX.** Architect prompt rules + registry gate
  (`dropUnresolvedToolReferences`) removing unresolvable references and reporting
  them in `droppedTools`.
- **FILES.** `src/lib/agent/resolution.ts`, `src/convex/architect.ts`.
- **TESTS.** `architectToolReferences.e2e.test.ts` (6).
- **RESULT.** PASS.
- **REMAINING.** The gate removes; it cannot substitute a missing capability.

### F. Knowledge architecture clarification
- **PHASE.** Architectural clarification.
- **PROBLEM.** Knowledge-vs-tool confusion (see E).
- **FIX.** Knowledge is an agent-scoped corpus retrieved and injected by the
  runtime; never a tool. Documented in the Architect prompt and enforced by the
  gate.
- **FILES.** `knowledge.ts`, `runtimeContext.ts`, `resolution.ts`.
- **TESTS.** `engine.test.ts` (11).
- **RESULT.** PASS.
- **REMAINING.** Lexical retrieval; PDF unsupported.

### G. Registry reconciliation
- **PHASE.** Hardening.
- **PROBLEM.** A deployment seeded by an older release kept stale built-in rows
  (missing `executor`/`executable`), so capability detection was wrong.
- **ROOT CAUSE.** Seeding only when the tools table was empty.
- **FIX.** Additive reconciliation shared by client (`seedTools`) and internal
  (`reconcileBuiltinTools`) entry points; never deletes; never re-enables a
  disabled built-in; never touches custom tools.
- **FILES.** `src/convex/seed.ts`.
- **TESTS.** `registryReconciliation.e2e.test.ts` (9).
- **RESULT.** PASS.
- **REMAINING.** Existing duplicates are left in place by design.

### H. Authentication hardening
- **PHASE.** Security hardening.
- **PROBLEM.** An Anonymous provider existed; anonymous accounts could reach
  account-level operations.
- **FIX.** Remove Anonymous; email OTP only + federated customJwt;
  `assertAccountIdentity` rejects `isAnonymous`.
- **FILES.** `src/convex/auth.ts`, `auth.config.ts`, `auth/emailOtp.ts`, `authz.ts`.
- **TESTS.** `authz.test.ts` (17), `v1Hardening.e2e.test.ts` (29).
- **RESULT.** PASS.
- **REMAINING.** Real OTP delivery NOT VERIFIED.

### I. SSRF hardening
- **PHASE.** Security hardening.
- **PROBLEM.** Outbound HTTP needed a single, correct egress guard.
- **FIX.** `urlSafety.ts`: allowlist, DNS classification of every answer, pinning,
  rebinding detection, redirect re-validation, write-method refusal, size cap,
  timeouts.
- **FILES.** `src/lib/agent/urlSafety.ts`, `executors.ts`.
- **TESTS.** `ssrf.e2e.test.ts` (23), `security.test.ts` (23).
- **RESULT.** PASS.
- **REMAINING.** Operators can widen policy via env flags by design.

### J. Secret vault
- **PHASE.** Security hardening.
- **PROBLEM.** User credentials needed safe storage and owner isolation.
- **FIX.** AES-256-GCM at rest (`v1.iv.tag.ct`), HKDF-SHA256 purpose-bound keys,
  fail-closed, plaintext refusal, owner-scoped store that never returns values.
- **FILES.** `src/convex/secretVault.ts`, `secretStore.ts`, `settings.ts`.
- **TESTS.** `secretsAtRest.e2e.test.ts` (8), `secrets.test.ts` (5).
- **RESULT.** PASS.
- **REMAINING.** Fails closed without the master key.

### K. Approval hardening
- **PHASE.** Hardening.
- **PROBLEM.** A pause can outlive the process; a double resume would duplicate side
  effects.
- **FIX.** Durable `PersistedRunState`, exactly-once `claimResume` CAS, immutable
  mode, pinned re-authorization, TTL expiry, idempotent signed notifications.
- **FILES.** `src/convex/approvals.ts`, `runtime.ts`, `executions.ts`,
  `runtimeNotify.ts`, `src/lib/agent/approvalNotify.ts`.
- **TESTS.** `p0Hardening.e2e.test.ts` (7), `approvalNotification.e2e.test.ts` (6),
  probe.
- **RESULT.** PASS.
- **REMAINING.** Real third-party delivery NOT VERIFIED.

### L. Scheduler hardening
- **PHASE.** Hardening.
- **PROBLEM.** An unbounded scheduler is a cost-amplification primitive.
- **FIX.** Min cadence (15 min), caps, recursion refusal, scheduler approval gate,
  atomic claim, version pinning, stale recovery.
- **FILES.** `src/lib/agent/schedulerPolicy.ts`, `src/convex/schedules.ts`,
  `crons.ts`, `executions.ts`.
- **TESTS.** probe, `p0Hardening.e2e`.
- **RESULT.** PASS.
- **REMAINING.** 5-minute cron interval vs. "every minute" comment (TD-03); hosted
  cron not directly observed.

## 2. Current state

All of the above are present and green in the audited tree: 315 passed / 1 skipped
(316 collected), typecheck 0, lint 0 errors / 19 warnings, Convex ready.
