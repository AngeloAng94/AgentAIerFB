# 14 — Testing and Verification

## 1. Framework and configuration

- **Runner:** vitest `^5.0.1` (`bun run test` → `vitest run`).
- **Config:** `vitest.config.ts` — node environment, `include: ["src/**/*.test.ts"]`,
  `setupFiles: ["./vitest.setup.ts"]`.
- **Setup:** `vitest.setup.ts` sets `AGENTAIER_ENCRYPTION_KEY` to a fixed test-only
  value so vault tests run.
- **Backend harness:** tests run the **real** Convex functions with `convex-test`
  (`t.fetch` for the HTTP surface, `convex-test` 0.0.54) plus local HTTP servers
  (`harness.ts`: `newBackend`, `startServer`, `startJsonServer`,
  `startRedirectServer`, `startProvider`, `useLiveProvider`, `withEnv`,
  `drainScheduled`).

## 2. Current measured status (this audit)

| Gate | Command | Result |
|---|---|---|
| Tests | `bun run test` | **22 files passed; 315 passed, 1 skipped (316 collected); 0 failed** |
| Typecheck | `bun tsc -b --noEmit` | **0 errors (exit 0)** |
| Lint | `bun run lint` | **0 errors / 19 warnings** (baseline) |
| Convex | `bun convex dev --once` | **"Convex functions ready!" (11.85s), exit 0** |

Deployment: `freebuff:98621940-1ee0-4bd9-bb52-cade21d85690:dev/vly-dev-service-account`
(`https://lovely-chicken-656.convex.cloud`).

## 3. Per-file test inventory

| File | Tests |
|---|---|
| `zz_audit_probe.test.ts` | 24 (1 skipped: opt-in `REAL PROVIDER SMOKE`) |
| `pipeline.e2e.test.ts` | 23 |
| `deployment.e2e.test.ts` | 35 |
| `p0SecurityRegression.e2e.test.ts` | 11 |
| `v1Hardening.e2e.test.ts` | 29 |
| `p0Hardening.e2e.test.ts` | 7 |
| `toolResolution.test.ts` | 18 |
| `approvalNotification.e2e.test.ts` | 6 |
| `registryReconciliation.e2e.test.ts` | 9 |
| `ssrf.e2e.test.ts` | 23 |
| `agentLoop.e2e.test.ts` | 6 |
| `apiKeyHandling.e2e.test.ts` | 16 |
| `secretsAtRest.e2e.test.ts` | 8 |
| `webSearchArguments.e2e.test.ts` | 5 |
| `finalOutputSerialization.e2e.test.ts` | 12 |
| `webSearchLiveProtocol.e2e.test.ts` | 5 |
| `architectToolReferences.e2e.test.ts` | 6 |
| `security.test.ts` | 23 |
| `secrets.test.ts` | 5 |
| `scenarios.test.ts` | 17 |
| `engine.test.ts` | 11 |
| `authz.test.ts` | 17 |

## 4. Classification legend

`REAL LIVE TEST` · `SCRIPTED PROVIDER` · `UNIT TEST` · `INTEGRATION TEST` ·
`MOCKED TEST` · `NOT EXECUTED`.

| Suite | Classification |
|---|---|
| `webSearchLiveProtocol.e2e` | REAL LIVE (real HTTPS to DuckDuckGo) |
| `ssrf.e2e` | INTEGRATION (real sockets + injectable resolver) |
| `deployment.e2e`, `p0SecurityRegression.e2e` | INTEGRATION (real HTTP router via `t.fetch`) |
| `pipeline.e2e`, `agentLoop.e2e`, `finalOutputSerialization.e2e`, probe | INTEGRATION with a SCRIPTED PROVIDER |
| `apiKeyHandling.e2e` | INTEGRATION with a scripted provider + vault |
| `engine.test`, `toolResolution.test`, `security.test`, `secrets.test`, `scenarios.test`, `authz.test` | UNIT |
| `registryReconciliation.e2e`, `p0Hardening.e2e`, `v1Hardening.e2e`, `approvalNotification.e2e`, `architectToolReferences.e2e` | INTEGRATION (real Convex functions) |
| `zz_audit_probe` `REAL PROVIDER SMOKE` | NOT EXECUTED (opt-in; skipped) |

## 5. Incident / fix register

Each entry: SYMPTOM · ROOT CAUSE · FIX · TEST · RESULT · REMAINING LIMITATION.

### I-1. Web Search wrong backend endpoint
- Symptom: valid queries returned `results: []`; recorded as successful searches.
- Root cause: executor used DuckDuckGo's instant-answer API, not a web search.
- Fix: switched to `https://html.duckduckgo.com/html/` + `parseSearchResults` /
  `unwrapSearchResultUrl`.
- Test: `webSearchLiveProtocol.e2e.test.ts` (5).
- Result: PASS (live-verified: 5 ranked results during this audit lineage).
- Remaining: parser depends on DuckDuckGo's HTML shape.

### I-2. Web Search live protocol validation
- Symptom: none after I-1; this suite pins the exact document shape.
- Fix: regression test built from a real captured page.
- Test: same suite.
- Result: PASS.
- Remaining: external markup changes would break the parser.

### I-3. Empty search result failure semantics
- Symptom: a zero-result search was reported as success.
- Root cause: empty output treated as success.
- Fix: `WEB_SEARCH_NO_RESULTS` explicit failure; empty-args call rejected.
- Test: `webSearchArguments.e2e.test.ts` (5).
- Result: PASS.
- Remaining: none observed.

### I-4. Native tool-call / observation loop
- Symptom: observations could be lost or malformed across turns.
- Root cause: message contract gaps.
- Fix: `toolMessages.ts` (`validateToolMessageContract` /
  `repairToolMessageContract`), `tool_call_id` preservation,
  `toolExchangeMessages`.
- Test: `agentLoop.e2e.test.ts` (6), probe.
- Result: PASS.
- Remaining: none observed.

### I-5. Final output `[object Object]` serialization
- Symptom: a structured final answer displayed as `[object Object]`.
- Root cause: generic string coercion of a non-string value.
- Fix: `serializeFinalOutput` (`finalOutput.ts`) used at all three final-output
  sites.
- Test: `finalOutputSerialization.e2e.test.ts` (12).
- Result: PASS.
- Remaining: none observed.

### I-6. Architect invented `document_analysis`
- Symptom: an unrunnable persisted agent referencing a nonexistent tool.
- Root cause: a prompt instruction is not enforcement; knowledge was modeled as a
  tool.
- Fix: prompt rules + `dropUnresolvedToolReferences` registry gate + `droppedTools`.
- Test: `architectToolReferences.e2e.test.ts` (6).
- Result: PASS.
- Remaining: the gate removes references; it cannot substitute a capability.

### I-7. Knowledge indexing
- Symptom: — (feature hardening).
- Fix: extraction/chunking/embedding pipeline in `knowledge.ts`; PDF explicitly
  refused.
- Test: `engine.test.ts` (11).
- Result: PASS.
- Remaining: lexical retrieval; PDF unsupported.

### I-8. Authentication hardening
- Symptom: —.
- Fix: Anonymous provider removed; email OTP only + federated customJwt;
  `assertAccountIdentity` rejects anonymous accounts.
- Test: `authz.test.ts` (17), `v1Hardening.e2e` (29).
- Result: PASS.
- Remaining: real OTP delivery NOT VERIFIED.

### I-9. Secret encryption
- Symptom: —.
- Fix: AES-256-GCM vault, HKDF keys, fail-closed, plaintext refusal; owner-scoped
  store never returns values.
- Test: `secretsAtRest.e2e.test.ts` (8), `secrets.test.ts` (5).
- Result: PASS.
- Remaining: a deployment without the key fails closed.

### I-10. SSRF protections
- Symptom: —.
- Fix: centralized `urlSafety.ts` guard (allowlist, DNS classification, pinning,
  rebinding detection, redirect re-validation, write-method refusal, size cap).
- Test: `ssrf.e2e.test.ts` (23), `security.test.ts` (23).
- Result: PASS.
- Remaining: operator env flags can widen policy by design.

### I-11. Approval idempotency
- Symptom: —.
- Fix: `claimResume` CAS, immutable mode, pinned re-authorization, notification
  idempotency key.
- Test: `p0Hardening.e2e.test.ts` (7), `approvalNotification.e2e.test.ts` (6),
  probe.
- Result: PASS.
- Remaining: real third-party endpoint delivery NOT VERIFIED.

### I-12. Scheduler safeguards
- Symptom: —.
- Fix: min cadence, caps, recursion refusal, scheduler approval gate, pinned
  version, atomic claim.
- Test: probe, `p0Hardening.e2e`.
- Result: PASS.
- Remaining: cron interval is 5 min vs. comment (TD-03); hosted cron not observed.

### I-13. Registry reconciliation
- Symptom: a deployment seeded by an older release kept stale built-in rows.
- Root cause: seeding only when the table was empty.
- Fix: additive reconciliation (`reconcileBuiltinToolsIn`) shared by client +
  internal entry points.
- Test: `registryReconciliation.e2e.test.ts` (9).
- Result: PASS.
- Remaining: duplicates are left in place (never deleted) by design.

### I-14. Feasibility gate
- Symptom: an unsupported request was turned into a substituted agent.
- Fix: deterministic pre-LLM feasibility (`feasibility.ts`) returning a structured
  refusal; the Architect never re-scopes the request.
- Test: `v1Hardening.e2e.test.ts` (29), `pipeline.e2e` (23).
- Result: PASS.
- Remaining: capability detection is deterministic/heuristic, not semantic.

## 6. Verification honesty

- Real-provider smoke (actual OpenAI `gpt-4o`) was **NOT EXECUTED**: no
  `LLM_API_KEY` exists anywhere in this environment, and the opt-in test is gated
  behind `AGENTAIER_REAL_PROVIDER_SMOKE=1` + `LLM_API_KEY`.
- Only the Web Search backend was live-verified against a real external system.
- Browser/OTP flows are NOT VERIFIED (no browser session).
