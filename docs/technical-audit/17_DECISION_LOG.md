# 17 — Architectural Decision Log

Reconstructed from source. Dates are **not** invented — no commit history is
available in this environment, so decisions are ordered by their dependency, not
by calendar date.

---

## D-01 — Backend on Convex (single deployment)
- **Decisions:** use Convex queries/mutations/actions as the only backend; a React
  SPA frontend.
- **Alternatives:** a standalone Node/Express server; a different BaaS.
- **Reason:** reactive queries, built-in transactional DB, cron, HTTP actions,
  auth integration; no separate server to operate.
- **Implementation:** `src/convex/*`; frontend talks only to Convex.
- **Consequences:** all backend logic is Convex functions; long-running work shares
  Convex action limits (TD-07).
- **Status:** IMPLEMENTED.

## D-02 — Canonical `AgentSpecification` as the contract
- **Decision:** one normalized specification shape flows through every layer.
- **Alternatives:** ad-hoc per-screen payloads.
- **Reason:** UI, backend actions, compiler, and runtime must agree on the same
  object; normalization repairs LLM output deterministically.
- **Implementation:** `spec.ts`, `normalize.ts`; `toSpecificationInput`.
- **Consequences:** a single place to validate; the legacy `toolIds` shape is
  normalized rather than removed.
- **Status:** IMPLEMENTED.

## D-03 — One runtime for every origin
- **Decision:** Test Lab, deployment API, webhook, and scheduler all call the same
  engine; callers differ only in identity/spec-source/persistence.
- **Alternatives:** separate engines per interface.
- **Reason:** one place to harden; no behavior drift.
- **Implementation:** `runtime.ts` (`executeAgent`, `runForDeployment`,
  `runForSchedule`, `resumeAfterApproval`); persistence gateway.
- **Consequences:** every fix benefits all origins; every bug affects all origins.
- **Status:** IMPLEMENTED.

## D-04 — Registry-driven tools (no hardcoded tool list)
- **Decision:** the `tools` table + `registry.ts` are the single source of truth for
  what exists, is enabled, and needs configuration.
- **Alternatives:** a hardcoded tool switch in the runtime.
- **Reason:** reconciliation and capability detection must derive from one registry.
- **Implementation:** `seed.ts`, `registry.ts`, `tools.ts`.
- **Consequences:** adding a tool is a registry change (real work still needs an
  executor).
- **Status:** IMPLEMENTED.

## D-05 — OpenAI-compatible provider abstraction
- **Decision:** a single `chatCompletion` transport with an OpenAI-compatible
  request/response shape; user or platform credentials.
- **Alternatives:** provider-specific SDKs.
- **Reason:** swap providers via base URL/model; keep the security surface in one
  seam.
- **Implementation:** `llm.ts`, `llmConfig.ts`, `llmtypes.ts`.
- **Consequences:** provider-specific features are limited to `strict` tool flags.
- **Status:** IMPLEMENTED (real provider NOT VERIFIED).

## D-06 — Secret vault (AES-256-GCM at rest)
- **Decision:** encrypt credentials at rest; never return a value to the client.
- **Alternatives:** plaintext settings; platform-only credentials.
- **Reason:** user-provided keys must be stored safely; owner isolation.
- **Implementation:** `secretVault.ts`, `secretStore.ts`, `settings.ts`.
- **Consequences:** the deployment fails closed without `AGENTAIER_ENCRYPTION_KEY`.
- **Status:** IMPLEMENTED + TESTED.

## D-07 — Centralized SSRF guard
- **Decision:** all egress passes one guard with allowlist + DNS classification +
  pinning + redirect re-validation + write-method control.
- **Alternatives:** per-executor ad-hoc checks.
- **Reason:** one correct place to reason about the network boundary.
- **Implementation:** `urlSafety.ts`; used by `httpExecutor`, `llm.ts`,
  `runtimeNotify.ts`.
- **Consequences:** operators can only widen policy via explicit env flags.
- **Status:** IMPLEMENTED + TESTED.

## D-08 — Immutable version snapshots + deployment pinning
- **Decision:** `agentVersions` snapshots are append-only; deployments/schedules pin
  a version.
- **Alternatives:** mutable agents only.
- **Reason:** reproducible, auditable runs; historical executions stay valid.
- **Implementation:** `agents.ts`, `deployments.ts`, `schedules.ts`.
- **Consequences:** editing an agent does not change a live deployment until
  redeploy; `agents.update` is an exception (TD-02).
- **Status:** PARTIALLY IMPLEMENTED.

## D-09 — Human-in-the-loop approvals with exactly-once resume
- **Decision:** a gate pauses the run; resume is CAS-claimed; mode is immutable; the
  tool is re-authorized against the pinned version.
- **Alternatives:** in-memory pause; optimistic resume.
- **Reason:** a pause can outlive the process; a double resume would duplicate side
  effects.
- **Implementation:** `runtime.ts`, `approvals.ts`, `executions.ts` (`claimResume`).
- **Consequences:** durable pending state; TTL expiry closes abandoned gates.
- **Status:** IMPLEMENTED + TESTED.

## D-10 — Knowledge architecture: retrieval is context injection
- **Decision:** knowledge is an agent-scoped corpus retrieved and injected; it is
  **not** a tool.
- **Alternatives:** model document analysis as a tool call.
- **Reason:** retrieval is deterministic and belongs to the runtime; modeling it as
  a tool produced the `document_analysis` incident (D-14).
- **Implementation:** `knowledge.ts`, `runtimeContext.loadKnowledgeCorpus`.
- **Consequences:** no doc-analysis tool; PDF unsupported; lexical retrieval
  (TD-04/TD-05).
- **Status:** IMPLEMENTED + TESTED.

## D-11 — Web Search via the DuckDuckGo results endpoint
- **Decision:** use the keyless HTML results endpoint; zero results = failure.
- **Alternatives:** the instant-answer API (rejected: empty for topical queries); a
  paid search API (rejected: no key in this deployment).
- **Reason:** real ranked results without a credential.
- **Implementation:** `executors.ts` (`SEARCH_ENDPOINT`, `parseSearchResults`).
- **Consequences:** parser coupled to DDG markup.
- **Status:** IMPLEMENTED + TESTED + LIVE VERIFIED.

## D-12 — Deterministic final-output serialization
- **Decision:** final answers pass through `serializeFinalOutput`.
- **Alternatives:** string coercion.
- **Reason:** coercion produced `[object Object]`.
- **Implementation:** `finalOutput.ts` used at all three final-output sites.
- **Status:** IMPLEMENTED + TESTED.

## D-13 — Native tool-call / observation contract
- **Decision:** observations reach the model as proper tool messages with
  `tool_call_id`; the contract is validated and repaired.
- **Alternatives:** free-text observations.
- **Reason:** providers require a well-formed message sequence.
- **Implementation:** `toolMessages.ts`, `toolMessages.validate/repair`.
- **Status:** IMPLEMENTED + TESTED.

## D-14 — Architect registry gate (the `document_analysis` fix)
- **Decision:** validate model-generated tool references against the registry at
  generation time; remove (never substitute) unresolvable references; report them in
  `droppedTools`.
- **Alternatives:** rely on prompt rules alone; substitute a similar tool.
- **Reason:** a prompt is not enforcement; downstream stages run after persistence
  and can only report.
- **Implementation:** `dropUnresolvedToolReferences` (`resolution.ts`),
  `architect.ts` prompt rules + gate.
- **Consequences:** the persisted specification is always compilable; intent
  preservation is honest (the missing capability is reported).
- **Status:** IMPLEMENTED + TESTED.

## D-15 — Deterministic feasibility gate before any LLM call
- **Decision:** unsupported requests are refused with a structured result before
  invoking the LLM; the Architect never re-scopes the request.
- **Alternatives:** let the model improvise.
- **Reason:** prevents substituting a different capability for the one requested.
- **Implementation:** `feasibility.ts`, `architect.ts`.
- **Consequences:** feasibility is heuristic; capability detection is not semantic.
- **Status:** IMPLEMENTED + TESTED.

## D-16 — API keys as hashes with scope
- **Decision:** store only a SHA-256 hash + prefix/last4/scope; return the raw key
  once.
- **Alternatives:** store raw keys.
- **Reason:** a DB leak must not yield usable keys.
- **Implementation:** `apiKeys.ts`, `apiKey.ts`, `publicApi.ts`.
- **Status:** IMPLEMENTED + TESTED.
