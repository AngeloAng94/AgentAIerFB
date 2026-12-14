# AgentAIer — Technical Master Audit

```
PROJECT: AgentAIer — AI Agent Operating System (by ANTHERA)
AUDIT_DATE: 2026-09-29
AUDIT_VERSION: 1.0
SOURCE_COMMIT: NOT AVAILABLE (git commands are blocked in this environment)
BRANCH: NOT AVAILABLE (same reason)
RUNTIME_STATUS: OPERATIONAL (Convex functions ready; one engine)
TEST_STATUS: 315 passed / 1 skipped / 0 failed (316 collected, 22 files)
TYPECHECK_STATUS: PASS (bun tsc -b --noEmit, 0 errors)
LINT_STATUS: PASS (0 errors / 19 warnings — baseline)
CONVEX_STATUS: PASS (bun convex dev --once — "Convex functions ready!")
KNOWN_BLOCKERS: real LLM provider credential absent; git/history unavailable; no browser session; .env reads blocked
KNOWN_LIMITATIONS: see doc 16 (TD-01..TD-16)
LAST_VERIFIED: 2026-09-29 (this audit lineage)
```

This document is the **single entry point**. It is a factual snapshot, not
marketing. Status vocabulary: `IMPLEMENTED` · `IMPLEMENTED + TESTED` ·
`IMPLEMENTED + LIVE VERIFIED` · `PARTIALLY IMPLEMENTED` · `EXPERIMENTAL` ·
`FOUNDATION ONLY` · `NOT VERIFIED` · `KNOWN LIMITATION` · `BLOCKED` ·
`NOT IMPLEMENTED` · `ROADMAP`.

---

## 1. Project identity

- **Name:** AgentAIer.
- **Vendor:** ANTHERA (product mark: `public/logo.svg`; company mark:
  `src/assets/anthera-mark.svg`).
- **Packaging note:** `package.json` `"name"` is still `vite-template` (TD-14).
- **Platform:** a React 19 + Vite SPA on a Convex deployment (Freebuff-managed
  dev environment).

## 2. What AgentAIer is

An "AI Agent Operating System": describe an agent in natural language, and the
system produces a canonical specification, compiles it, and runs it as a real
tool-calling loop with persistence, approvals, scheduling, and a public API — all
through **one** execution engine.

## 3. Current architecture

Frontend → Convex (auth → Architect → feasibility → specification → normalization
→ validation → tool dependency resolution → compiler → runtime → LLM/tools/
knowledge → approvals → persistence → deployment/API). Full detail and Mermaid
diagrams: `docs/technical-audit/02_SYSTEM_ARCHITECTURE.md`.

## 4. Current runtime

`src/convex/runtime.ts` (1801 lines). Starts with registry reconciliation, compiles
the pinned/current specification, retrieves knowledge context, then loops: model
turn → (native `tool_calls` | JSON plan) → declared-tool check → permission →
scheduler/approval gate → argument validation → executor → observation → next turn
→ serialized final answer → persisted. Constants: max iterations 12, step timeout
60 s, repeated-tool-failure threshold 2, stale-running 15 min. Detail:
`docs/technical-audit/03_RUNTIME_DEEP_DIVE.md`.

## 5. Current capabilities

The authoritative list is `docs/technical-audit/15_CAPABILITY_MATRIX.md`. In
summary: agent creation/editing/versioning, feasibility, validation, compilation,
runtime, OpenAI-compatible provider, Web Search (live-verified), HTTP tool (SSRF
guarded), Knowledge (lexical), approvals, scheduler, signed notifications,
deployments, public API, `.agentai` import/export, deterministic evaluation,
email-OTP + federated auth, authorization, demo mode, quotas, secret vault, registry
reconciliation, dependency resolution, output serialization.

## 6. Current security model

One centralized egress guard (`urlSafety.ts`), AES-256-GCM secrets at rest
(`secretVault.ts`), server-derived identity (`authz.ts`), API keys as hashes,
idempotent approvals, cross-user isolation via `NOT_FOUND`, platform-credential
isolation, export secret scanning. No compliance certification exists. Detail:
`docs/technical-audit/10_SECURITY_AND_TRUST_BOUNDARY.md`.

## 7. Authentication model

Email OTP (`email-otp`, 6-digit, 15 min) + federated `customJwt` (Freebuff issuer,
RS256). Anonymous provider removed. Identity is always server-derived. Detail:
`docs/technical-audit/11_AUTH_AUTHORIZATION_AND_IDENTITY.md`.

## 8. Knowledge architecture

Agent-scoped corpus; extraction → chunking (900/150) → local hashed term-frequency
embedding (dim 256) → storage → lexical retrieval (topK 4, min 0.02) → context
injection. **Lexical, not semantic.** PDF explicitly refused. Knowledge is **not**
a tool. Detail: `docs/technical-audit/08_KNOWLEDGE_AND_RAG.md`.

## 9. Tool architecture

Registry-driven (`tools` table + `registry.ts`); built-ins reconciled additively;
executors separate from definitions. Three executors do real work
(`http`, `web_search`, `scheduler`). Detail:
`docs/technical-audit/07_TOOL_REGISTRY_AND_EXECUTION.md`.

## 10. LLM architecture

One OpenAI-compatible transport seam (`llm.ts`) with config/credential policy
(`llmConfig.ts`), SSRF-checked base URL, key normalization, and platform-credential
isolation. Real provider NOT VERIFIED. Detail:
`docs/technical-audit/09_LLM_PROVIDER_LAYER.md`.

## 11. Deployment model

Deployments pin an agent version (validated through the compiler first) and
knowledge document ids; a run compiles the pinned snapshot. Detail:
`docs/technical-audit/13_DEPLOYMENT_AND_API.md`.

## 12. API model

`POST /v1/deployments/{id}/run`, `POST /v1/webhooks/{id}`,
`GET /v1/executions/{id}`, `GET /v1/executions?executionId=`, `GET /v1/health`.
Bearer `agai_…` keys, scope `deployment:run`, per-owner rate limits, 256 KB body
cap. Detail: `docs/technical-audit/13_DEPLOYMENT_AND_API.md`.

## 13. Current test status

22 files, 315 passed, 1 skipped (opt-in real-provider smoke), 0 failed. Scripted
provider for LLM paths; real Convex functions via `convex-test`; real HTTP router
via `t.fetch`. Detail: `docs/technical-audit/14_TESTING_AND_VERIFICATION.md`.

## 14. Real-world verification status

- **LIVE VERIFIED:** the Web Search backend (real HTTPS to DuckDuckGo).
- **NOT VERIFIED — REQUIRES MANUAL CONFIRMATION:** real LLM provider completion;
  real email OTP delivery; hosted cron execution; real third-party notification
  delivery; PDF ingestion.

## 15. Known limitations

See `docs/technical-audit/16_KNOWN_LIMITATIONS_AND_TECHNICAL_DEBT.md` (TD-01..TD-16):
error-taxonomy gaps, `agents.update` version divergence, 5-minute cron vs. comment,
lexical retrieval, PDF unsupported, `schemaValidation:false`, synchronous execution,
live-provider gap, mock executor fallback, no real email sending, no frontend tests,
no retention policy, phrase-match evaluation, doc discrepancies, fixed Knowledge
params, unobserved hosted paths.

## 16. Technical debt

Same document (doc 16), ordered by impact. Highest-impact: TD-01 (error taxonomy),
TD-02 (version divergence), TD-03 (scheduler cadence), TD-04 (lexical retrieval),
TD-08 (live-provider gap).

## 17. Architectural decisions

See `docs/technical-audit/17_DECISION_LOG.md` (D-01..D-16).

## 18. Resolved regressions

1. Web Search wrong backend endpoint → results endpoint.
2. Web Search zero-result semantics → `WEB_SEARCH_NO_RESULTS` failure.
3. Tool-call/observation contract → validated/repaired tool messages.
4. Final output `[object Object]` → `serializeFinalOutput`.
5. Architect invented `document_analysis` → registry gate
   (`dropUnresolvedToolReferences`).
See `docs/technical-audit/18_DEVELOPMENT_HISTORY.md`.

## 19. Open technical issues

The unresolved items in doc 16 (TD-01..TD-16). None are hidden or downgraded.

## 20. Recommended next development steps

`docs/technical-audit/19_NEXT_DEVELOPMENT_ROADMAP.md`. P0: run the real-provider
smoke; fix the error taxonomy; decide the version-bump policy. (Informational only —
this audit implements nothing.)

## 21. Links to all detailed audit documents

- `docs/technical-audit/01_EXECUTIVE_TECHNICAL_AUDIT.md`
- `docs/technical-audit/02_SYSTEM_ARCHITECTURE.md`
- `docs/technical-audit/03_RUNTIME_DEEP_DIVE.md`
- `docs/technical-audit/04_CODEBASE_MAP.md`
- `docs/technical-audit/05_DATA_MODEL_AND_PERSISTENCE.md`
- `docs/technical-audit/06_AGENT_LIFECYCLE.md`
- `docs/technical-audit/07_TOOL_REGISTRY_AND_EXECUTION.md`
- `docs/technical-audit/08_KNOWLEDGE_AND_RAG.md`
- `docs/technical-audit/09_LLM_PROVIDER_LAYER.md`
- `docs/technical-audit/10_SECURITY_AND_TRUST_BOUNDARY.md`
- `docs/technical-audit/11_AUTH_AUTHORIZATION_AND_IDENTITY.md`
- `docs/technical-audit/12_APPROVALS_SCHEDULER_AND_GOVERNANCE.md`
- `docs/technical-audit/13_DEPLOYMENT_AND_API.md`
- `docs/technical-audit/14_TESTING_AND_VERIFICATION.md`
- `docs/technical-audit/15_CAPABILITY_MATRIX.md`
- `docs/technical-audit/16_KNOWN_LIMITATIONS_AND_TECHNICAL_DEBT.md`
- `docs/technical-audit/17_DECISION_LOG.md`
- `docs/technical-audit/18_DEVELOPMENT_HISTORY.md`
- `docs/technical-audit/19_NEXT_DEVELOPMENT_ROADMAP.md`
- `docs/technical-audit/20_AI_DEVELOPER_HANDOFF.md`
- `AUDIT_VERIFICATION.md`
