# 01 — Executive Technical Audit

PROJECT: AgentAIer — AI Agent Operating System (by ANTHERA)
AUDIT DATE: 2026-09-29
AUDIT VERSION: 1.0
SOURCE COMMIT: NOT AVAILABLE — git commands are blocked in this environment (Vly manages version control)
BRANCH: NOT AVAILABLE — same reason
AUTHOR: read-only technical audit

This document is a factual summary. It is not marketing material, and it contains
no subjective scores. Status labels are used consistently across the audit:

`IMPLEMENTED` · `IMPLEMENTED + TESTED` · `IMPLEMENTED + LIVE VERIFIED` ·
`PARTIALLY IMPLEMENTED` · `EXPERIMENTAL` · `FOUNDATION ONLY` · `NOT VERIFIED` ·
`KNOWN LIMITATION` · `BLOCKED` · `NOT IMPLEMENTED` · `ROADMAP`

"TESTED" means covered by an automated test in `src/**/*.test.ts` that runs in
`bun run test`. "LIVE VERIFIED" means it was exercised against a real external
system during this audit lineage (not against a scripted local server).

---

## 1. What AgentAIer is, technically

A single-page React 19 + Vite frontend on top of a Convex deployment. The backend
implements an "agent operating system":

1. **Architect** (`src/convex/architect.ts`) turns a natural-language request into
   a canonical `AgentSpecification` (`src/lib/agent/spec.ts`), using a live LLM or
   a deterministic Demo generator (`src/convex/demo.ts`).
2. **Pipeline** — Validation (`validation.ts`) → Tool Dependency Resolution
   (`resolution.ts`) → Compiler (`compiler.ts`) produces a `RuntimeConfig`.
3. **One runtime** (`src/convex/runtime.ts`) executes that config in a real
   tool-calling loop against an OpenAI-compatible provider, persisting an
   execution record plus an ordered step trace.
4. **Interfaces over the same runtime** — Test Lab (session), deployment API and
   webhook (API key), scheduler (Convex cron). There is exactly one execution
   engine; callers differ only in identity source, specification source
   (pinned version) and persistence gateway.

## 2. Major subsystems and their actual state

| Subsystem | State | Evidence |
|---|---|---|
| Canonical `AgentSpecification` + normalization | IMPLEMENTED + TESTED | `src/lib/agent/spec.ts`, `normalize.ts`; `engine.test.ts`, `scenarios.test.ts` |
| Architect (intent analysis, spec generation) | IMPLEMENTED + TESTED (live LLM path NOT VERIFIED) | `src/convex/architect.ts`; `pipeline.e2e.test.ts`, `architectToolReferences.e2e.test.ts` |
| Feasibility gate (deterministic, pre-LLM) | IMPLEMENTED + TESTED | `src/lib/agent/feasibility.ts`; `v1Hardening.e2e.test.ts` |
| Tool registry + reconciliation | IMPLEMENTED + TESTED | `src/convex/seed.ts`, `registry.ts`; `registryReconciliation.e2e.test.ts` |
| Tool dependency resolution | IMPLEMENTED + TESTED | `src/lib/agent/resolution.ts`; `toolResolution.test.ts` |
| Compiler / RuntimeConfig | IMPLEMENTED + TESTED | `src/lib/agent/compiler.ts` |
| Runtime agent loop (native tool_calls + observations) | IMPLEMENTED + TESTED (scripted provider) | `src/convex/runtime.ts`; `agentLoop.e2e.test.ts`, `zz_audit_probe.test.ts` A1 |
| Executors (mock, http, web_search, scheduler, notify) | IMPLEMENTED + TESTED; only `http`, `web_search`, `scheduler` perform real work | `src/lib/agent/executors.ts` |
| Web Search live backend | IMPLEMENTED + TESTED + LIVE VERIFIED (2026-09-29, real HTTP, 5 ranked results) | `executors.ts` (`html.duckduckgo.com`); `webSearchLiveProtocol.e2e.test.ts` |
| HTTP tool + SSRF guard | IMPLEMENTED + TESTED (real sockets + injectable resolver) | `src/lib/agent/urlSafety.ts`; `ssrf.e2e.test.ts` |
| Knowledge ingestion + retrieval | IMPLEMENTED + TESTED; retrieval is LEXICAL (hashed term frequency), not semantic | `src/lib/agent/knowledge.ts`, `src/convex/knowledge.ts`; `engine.test.ts` |
| LLM provider layer | IMPLEMENTED + TESTED against a scripted endpoint; real provider BLOCKED here (no credential) | `src/convex/llm.ts`, `llmConfig.ts`; `toolResolution.test.ts`, `apiKeyHandling.e2e.test.ts` |
| Secret vault (AES-256-GCM at rest) | IMPLEMENTED + TESTED | `src/convex/secretVault.ts`; `secretsAtRest.e2e.test.ts` |
| Authentication (email OTP + federated customJwt) | IMPLEMENTED; OTP delivery NOT VERIFIED here | `src/convex/auth.ts`, `auth.config.ts`, `auth/emailOtp.ts` |
| Authorization / ownership | IMPLEMENTED + TESTED | `src/convex/authz.ts`; `authz.test.ts`, `v1Hardening.e2e.test.ts` |
| Approvals (gate, idempotent resume, TTL sweep) | IMPLEMENTED + TESTED | `runtime.ts`, `approvals.ts`, `executions.ts`; `p0Hardening.e2e.test.ts`, `zz_audit_probe.test.ts` A3 |
| Approval notifications (signed webhook + audit) | IMPLEMENTED + TESTED | `src/lib/agent/approvalNotify.ts`, `runtimeNotify.ts`, `approvalNotifications.ts`; `approvalNotification.e2e.test.ts` |
| Scheduler (real cron, pinning, guards) | IMPLEMENTED + TESTED; cron interval is 5 minutes (doc says 1) | `schedules.ts`, `crons.ts`, `schedulerPolicy.ts`; `p0Hardening.e2e.test.ts`, `zz_audit_probe.test.ts` A2/A6 |
| Versioning (immutable snapshots) | PARTIALLY IMPLEMENTED — `updateWithVersion` snapshots, `update` mutates without a snapshot | `src/convex/agents.ts` |
| Deployments + public API | IMPLEMENTED + TESTED through the real HTTP surface via `t.fetch` | `deployments.ts`, `publicApi.ts`, `http.ts`; `deployment.e2e.test.ts`, `p0SecurityRegression.e2e.test.ts` |
| Export / import (`.agentai`) | IMPLEMENTED + TESTED | `src/lib/agent/portable.ts`, `agentPackages.ts`; `deployment.e2e.test.ts` |
| Agent Guide generation | IMPLEMENTED + TESTED | `src/lib/agent/guide.ts`, `deploymentView.ts` |
| Evaluations | PARTIALLY IMPLEMENTED (deterministic phrase matching, explicitly not LLM judging) | `src/convex/evaluations.ts` |
| Rate limits / quotas | IMPLEMENTED + TESTED | `src/convex/rateLimits.ts`, `schedulerPolicy.ts`; `p0SecurityRegression.e2e.test.ts`, `zz_audit_probe.test.ts` |
| Demo Mode | IMPLEMENTED + TESTED | `src/convex/demo.ts`, `demoWorkspace.ts`; `scenarios.test.ts` |
| Docker / local runtime | ROADMAP (declared in `src/lib/agent/portable.ts` `RUNTIME_CAPABILITIES`) | no container image, no local binary |
| Billing / multi-tenant teams | NOT IMPLEMENTED | no table, no code path |

## 3. What is verified versus not verified

**Verified by automated tests (in-process Convex backend + local HTTP servers).**
315 tests pass across 22 files. Every e2e suite runs the *real* Convex functions
through `convex-test`; none stub the product code. Live Mode is exercised against
a local OpenAI-compatible server, HTTP side effects against real loopback
servers, and the deployment API through the real `http.ts` router.

**Verified against a real external system.**
Only the Web Search backend (a real HTTPS request to DuckDuckGo returning ranked
results) was live-verified in this audit lineage.

**NOT VERIFIED — REQUIRES MANUAL CONFIRMATION**
- A real provider completion (OpenAI `gpt-4o`): no credential exists in this
  environment and `LLM_API_KEY` is not set on the deployment. The opt-in smoke
  test exists (`zz_audit_probe.test.ts`, `REAL PROVIDER SMOKE`) and is skipped.
- Real email OTP sign-in end-to-end and real browser flows (no browser session
  available to this audit).
- Cron delivery by the hosted Convex platform (the sweep mutations are tested
  directly with an explicit `now`; the hosted scheduler itself is not observed).
- Approval notification delivery to a real third-party endpoint (a local
  receiver is used).
- PDF ingestion (explicitly unsupported and refused; see doc 08).

## 4. Architecture in one paragraph

The frontend talks to Convex queries/mutations/actions. Identity always comes
from the Convex Auth session or from a verified deployment API key — never from a
request field. An agent is an `agents` row plus immutable `agentVersions`
snapshots. Deployments and schedules pin a version; the runtime compiles the
pinned specification through the same Validation → Resolution → Compiler chain the
Studio uses, retrieves knowledge context from `knowledgeDocuments`/
`knowledgeChunks`, then loops: model turn → (native `tool_calls` | JSON plan) →
permission check → approval gate → argument validation → executor → observation
back to the model → final answer → serialized → persisted. Every side effect
passes the single SSRF/allowlist guard in `src/lib/agent/urlSafety.ts`.

## 5. Security model, in facts

- Outbound HTTP (tools, LLM base URL, approval notifications) goes through
  `guardedHttpRequest()`: scheme + embedded-credential checks, domain allowlist,
  DNS resolution with **every** answer classified, private/loopback/link-local/
  metadata/CGNAT/reserved blocking, address pinning with post-connect rebinding
  detection, redirect re-validation, response size cap and request timeout.
- Credentials are AES-256-GCM ciphertext in `secrets` (key derived by HKDF from
  `AGENTAIER_ENCRYPTION_KEY`; the vault fails closed when it is absent). No query
  returns a secret value; API keys are stored only as SHA-256 hashes.
- A platform LLM credential is never spent on a user-controlled endpoint
  (`llmConfig.resolveConfig` → `platformCredentialBlocked`, reason
  `custom-endpoint`), and demo workspaces never spend it by default.
- Approvals are re-authorized against the pinned version, claimed exactly once
  (`claimResume`), mode is immutable across a pause, and gates expire.
- Cross-user access answers `NOT_FOUND` (never `FORBIDDEN`), so ids cannot be
  probed.
- No compliance certification exists (no SOC 2 / ISO 27001 / GDPR / HIPAA / PCI
  evidence anywhere in the repository). Do not claim one.

## 6. Where the implementation and its own documentation disagree

| Documentation claim | Actual implementation | Consequence |
|---|---|---|
| `convex/crons.ts` comment: "Every minute Convex invokes `schedules.tick`"; schema comment: "fired by the Convex cron every minute" | `crons.interval("agentai-due-schedules", { minutes: 5 }, …)` | a due schedule can start up to ~5 minutes late |
| README "vitest, 210 tests" | 316 collected (315 pass, 1 opt-in skip) | stale count |
| `agents` is described as version-snapshotted | `agents.update` patches `name`/`instructions`/`status` with **no** version bump and no snapshot; the compiler reads `specification.instructions`, so the edited field may not affect a deployed/compiled run | see doc 06 §5 |
| Engine error taxonomy looks complete | `LLM_BAD_REQUEST`, `LLM_BASE_URL_INVALID`, `LLM_BASE_URL_BLOCKED`, `LLM_CREDENTIAL_BLOCKED`, `LLM_REDIRECT_BLOCKED`, `LLM_UNKNOWN` are thrown but missing from `AGENT_ERROR_CODES` in `src/lib/agent/errors.ts` | the UI cannot classify them (falls back to heuristics/`EXECUTION_ERROR`) |
| package identity | `package.json` `"name": "vite-template"` | packaging/traceability only |

Programmatic capability declarations in `src/lib/agent/portable.ts`
(`RUNTIME_CAPABILITIES`, `RUNTIME_TARGETS`) were cross-checked against the code
and agree with it (Docker/local runtime = ROADMAP).

## 7. Technical debt, highest impact first

1. **Provider taxonomy gaps** (doc 16, TD-01): engine codes missing from the
   client-facing list.
2. **Version-metadata divergence** (TD-02): `agents.update` bypasses versioning.
3. **Scheduler cadence jitter** (TD-03): 5-minute cron vs. "every minute" claim.
4. **Lexical retrieval only** (TD-04): hashed term-frequency vectors, no semantic
   embedding, no reranking, no retrieval-quality evaluation.
5. **PDF unsupported** (TD-05): explicit refusal, no parser.
6. **`schemaValidation: false`** (TD-06): Convex does not enforce table field
   types at write time; discipline lives in the mutations.
7. **Synchronous, in-action execution** (TD-07): a provider call runs inside one
   Convex action; long runs depend on action limits and on
   `recoverStale` (15 min, EXECUTION_TIMEOUT) for cleanup.
8. **Live-provider verification gap** (TD-08): no credential in this environment.
9. **`getExecutor` falls back to `mock`** for an unknown executor id (TD-09):
   a registry typo would produce mock output labelled as a real tool result.
10. **Real email sending not implemented** (TD-10): `notifyExecutor.live === false`.

## 8. Next development steps (informational only — see doc 19)

P0: live-provider smoke execution with a real key; fix the error-taxonomy gaps;
version-bump policy for `agents.update`. P1: semantic embedding provider swap
behind `embedText()`; scheduler interval/doc alignment; PDF extraction. P2:
Docker runtime (already declared ROADMAP), retrieval-quality evaluation.

## 9. Document index

- 02_SYSTEM_ARCHITECTURE.md · 03_RUNTIME_DEEP_DIVE.md · 04_CODEBASE_MAP.md
- 05_DATA_MODEL_AND_PERSISTENCE.md · 06_AGENT_LIFECYCLE.md
- 07_TOOL_REGISTRY_AND_EXECUTION.md · 08_KNOWLEDGE_AND_RAG.md
- 09_LLM_PROVIDER_LAYER.md · 10_SECURITY_AND_TRUST_BOUNDARY.md
- 11_AUTH_AUTHORIZATION_AND_IDENTITY.md
- 12_APPROVALS_SCHEDULER_AND_GOVERNANCE.md · 13_DEPLOYMENT_AND_API.md
- 14_TESTING_AND_VERIFICATION.md · 15_CAPABILITY_MATRIX.md
- 16_KNOWN_LIMITATIONS_AND_TECHNICAL_DEBT.md · 17_DECISION_LOG.md
- 18_DEVELOPMENT_HISTORY.md · 19_NEXT_DEVELOPMENT_ROADMAP.md
- 20_AI_DEVELOPER_HANDOFF.md
