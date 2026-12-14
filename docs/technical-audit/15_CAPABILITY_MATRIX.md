# 15 — Capability Matrix

This is the primary technical source of truth for what AgentAIer does today.
Legend: Y = yes, P = partial, N = no, — = not applicable.

Status vocabulary: `IMPLEMENTED + TESTED` · `IMPLEMENTED` · `PARTIALLY IMPLEMENTED` ·
`FOUNDATION ONLY` · `ROADMAP` · `NOT IMPLEMENTED` · `NOT VERIFIED`.

| Capability | Implemented | Automated Tested | Live Verified | Status | Limitations | Source Files | Tests |
|---|---|---|---|---|---|---|---|
| Agent creation | Y | Y | N | IMPLEMENTED + TESTED | live Architect path unverified | `architect.ts`, `agents.ts`, `normalize.ts` | `pipeline.e2e`, `architectToolReferences.e2e` |
| Agent editing (versioned) | Y | Y | N | IMPLEMENTED + TESTED | `updateWithVersion` snapshots; no UI round-trip test | `agents.ts` | `v1Hardening.e2e` |
| Agent editing (metadata, no version) | Y | N | N | IMPLEMENTED | `agents.update` does not bump version; may be overridden by embedded spec | `agents.ts` | — |
| Versioning (immutable snapshots) | P | Y | N | PARTIALLY IMPLEMENTED | not every mutation snapshots (TD-02) | `agents.ts`, `schema.ts` | `v1Hardening.e2e` |
| Feasibility gate | Y | Y | N | IMPLEMENTED + TESTED | deterministic/heuristic, not semantic | `feasibility.ts`, `architect.ts` | `v1Hardening.e2e` |
| Intent analysis | Y | Y | N | IMPLEMENTED + TESTED | live LLM path unverified | `architect.ts` | `pipeline.e2e` |
| Specification validation | Y | Y | — | IMPLEMENTED + TESTED | some codes absent from client list (TD-01) | `validation.ts`, `errors.ts` | `engine`, `scenarios` |
| Compilation | Y | Y | — | IMPLEMENTED + TESTED | — | `compiler.ts` | `engine`, `scenarios`, `pipeline.e2e` |
| Runtime loop (native tool_calls + plan) | Y | Y | N | IMPLEMENTED + TESTED (scripted provider) | synchronous in-action (TD-07) | `runtime.ts` | `agentLoop.e2e`, probe |
| OpenAI provider | Y | Y (scripted) | N | IMPLEMENTED + TESTED against scripted | real completion NOT VERIFIED | `llm.ts`, `llmConfig.ts` | `toolResolution`, `apiKeyHandling.e2e` |
| OpenAI-compatible custom base URL | Y | Y | N | IMPLEMENTED + TESTED | platform key blocked on custom endpoints | `llm.ts`, `llmConfig.ts` | `apiKeyHandling.e2e`, `ssrf.e2e` |
| Web Search tool | Y | Y | **Y** | IMPLEMENTED + TESTED + LIVE VERIFIED | parser depends on DDG markup | `executors.ts` | `webSearchLiveProtocol.e2e`, `webSearchArguments.e2e` |
| HTTP API tool | Y | Y | N | IMPLEMENTED + TESTED | write methods gated | `executors.ts`, `urlSafety.ts` | `ssrf.e2e`, `engine` |
| Scheduler tool (real) | Y | Y | N | IMPLEMENTED + TESTED | cron 5 min; hosted cron unobserved | `runtime.ts`, `schedules.ts` | `p0Hardening.e2e`, probe |
| Notify / Email tool | P | Y | N | PARTIALLY IMPLEMENTED | Live returns explicit failure (`live:false`) | `executors.ts`, `seed.ts` | `engine` |
| Knowledge ingestion | Y | Y | N | IMPLEMENTED + TESTED | `.txt`/`.csv`/`.md` only | `knowledge.ts`, `convex/knowledge.ts` | `engine` |
| Document ingestion (PDF) | N | Y | — | NOT IMPLEMENTED | explicitly refused | `knowledge.ts` | `engine` |
| Retrieval | Y | Y | N | IMPLEMENTED + TESTED | lexical, not semantic | `knowledge.ts` | `engine` |
| Embeddings (local hashed TF) | Y | Y | — | IMPLEMENTED + TESTED | not semantic; dim 256; no reranking | `knowledge.ts` | `engine` |
| Approvals (gate + resume) | Y | Y | N | IMPLEMENTED + TESTED | — | `runtime.ts`, `approvals.ts`, `executions.ts` | `p0Hardening.e2e`, probe |
| Scheduler (cron, pinning, guards) | Y | Y | N | IMPLEMENTED + TESTED | 5-min jitter; cron not observed | `schedules.ts`, `crons.ts`, `schedulerPolicy.ts` | probe, `p0Hardening.e2e` |
| Notifications (signed webhook) | Y | Y | N | IMPLEMENTED + TESTED | local receiver only | `runtimeNotify.ts`, `approvalNotify.ts` | `approvalNotification.e2e` |
| Deployments | Y | Y | N | IMPLEMENTED + TESTED | — | `deployments.ts` | `deployment.e2e` |
| Public API | Y | Y | N | IMPLEMENTED + TESTED | — | `http.ts`, `publicApi.ts` | `deployment.e2e`, `p0SecurityRegression.e2e` |
| Import/export `.agentai` | Y | Y | N | IMPLEMENTED + TESTED | — | `portable.ts`, `agentPackages.ts` | `deployment.e2e` |
| Evaluation | P | Y | N | PARTIALLY IMPLEMENTED | deterministic phrase match, not LLM judge | `evaluations.ts` | `v1Hardening.e2e` |
| Authentication (email OTP) | Y | P | N | IMPLEMENTED | real delivery NOT VERIFIED | `auth.ts`, `auth/emailOtp.ts` | `authz.test` |
| Authentication (federated JWT) | Y | N | N | IMPLEMENTED | NOT VERIFIED | `auth.config.ts` | — |
| Authorization / ownership | Y | Y | — | IMPLEMENTED + TESTED | — | `authz.ts` | `authz.test`, `v1Hardening.e2e` |
| Demo mode | Y | Y | N | IMPLEMENTED + TESTED | not an auth bypass | `demo.ts`, `demoWorkspace.ts` | `scenarios` |
| Quotas / rate limits | Y | Y | — | IMPLEMENTED + TESTED | fixed-window counters | `rateLimits.ts`, `schedulerPolicy.ts` | `p0SecurityRegression.e2e`, probe |
| Secret vault (AES-256-GCM) | Y | Y | — | IMPLEMENTED + TESTED | fails closed without key | `secretVault.ts`, `secretStore.ts` | `secretsAtRest.e2e`, `secrets.test` |
| SSRF protection | Y | Y | — | IMPLEMENTED + TESTED | operator env can widen policy | `urlSafety.ts` | `ssrf.e2e`, `security.test` |
| Registry reconciliation | Y | Y | N | IMPLEMENTED + TESTED | duplicates left in place | `seed.ts` | `registryReconciliation.e2e` |
| Tool dependency resolution | Y | Y | — | IMPLEMENTED + TESTED | — | `resolution.ts` | `toolResolution` |
| Output serialization | Y | Y | — | IMPLEMENTED + TESTED | — | `finalOutput.ts` | `finalOutputSerialization.e2e` |
| Tool argument validation | Y | Y | — | IMPLEMENTED + TESTED | — | `toolSchema.ts` | `webSearchArguments.e2e`, probe |
| Docker / local runtime | N | N | — | ROADMAP | declared only | `portable.ts` | — |
| Third-party cloud hosting | N | N | — | ROADMAP | declared only | `portable.ts` | — |
| Billing / multi-tenant teams | N | N | — | NOT IMPLEMENTED | no table or code | — | — |
| Compliance certification | N | — | — | NOT IMPLEMENTED | none present | — | — |
