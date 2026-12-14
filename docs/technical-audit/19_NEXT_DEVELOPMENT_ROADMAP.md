# 19 — Next Development Roadmap

Evidence-based only. This is **informational** — the audit implements none of it.
Every item names the finding it comes from (doc 16) and its type.

---

## P0 — Required before a production/pilot claim

### P0-1 — Run the real-provider smoke test
- **TYPE:** verification (not a feature).
- **WHY:** real OpenAI behavior has never been observed; TD-08 / TD-16. No
  production claim is honest without it.
- **IMPACT:** confirms tool-call format, latency, and error mapping against a real
  endpoint.
- **DEPENDENCIES:** an `LLM_API_KEY` (env) and a real network.
- **SOURCE FILES:** `src/convex/llm.ts`, `zz_audit_probe.test.ts`.
- **CURRENT STATUS:** BLOCKED (no credential).

### P0-2 — Close the provider error-taxonomy gap
- **TYPE:** bug fix.
- **WHY:** TD-01; the UI cannot classify several LLM failures.
- **IMPACT:** correct, actionable error messages.
- **DEPENDENCIES:** i18n entries.
- **SOURCE FILES:** `src/lib/agent/errors.ts`, `src/convex/llm.ts`.
- **CURRENT STATUS:** known gap.

### P0-3 — Decide and enforce the version-bump policy
- **TYPE:** correctness / hardening.
- **WHY:** TD-02; `agents.update` edits may not affect a compiled run and leave no
  history.
- **IMPACT:** predictable agent behavior and auditability.
- **DEPENDENCIES:** a decision on field precedence.
- **SOURCE FILES:** `src/convex/agents.ts`, `src/lib/agent/resolution.ts`.
- **CURRENT STATUS:** known gap.

---

## P1 — Important hardening

### P1-1 — Align scheduler cadence with its documentation
- **TYPE:** hardening / documentation.
- **WHY:** TD-03.
- **IMPACT:** predictable schedule timing.
- **SOURCE FILES:** `src/convex/crons.ts`, `schema.ts` comments.
- **CURRENT STATUS:** 5-minute interval vs. "every minute" comments.

### P1-2 — Semantic embedding behind `embedText()`
- **TYPE:** feature / optimization.
- **WHY:** TD-04; lexical retrieval misses paraphrases.
- **IMPACT:** materially better document QA.
- **DEPENDENCIES:** an embedding provider + credential.
- **SOURCE FILES:** `src/lib/agent/knowledge.ts`.
- **CURRENT STATUS:** foundation (interface ready).

### P1-3 — PDF ingestion
- **TYPE:** feature.
- **WHY:** TD-05; a common document type.
- **IMPACT:** broader knowledge coverage.
- **SOURCE FILES:** `src/lib/agent/knowledge.ts`, `src/convex/knowledge.ts`.
- **CURRENT STATUS:** explicitly refused.

### P1-4 — Fail closed for an unknown executor in Live Mode
- **TYPE:** hardening.
- **WHY:** TD-09; mock output could be labelled real.
- **SOURCE FILES:** `src/lib/agent/executors.ts`.
- **CURRENT STATUS:** silent mock fallback.

### P1-5 — Real notification/email delivery
- **TYPE:** feature.
- **WHY:** TD-10; the Email Sender tool cannot send in Live Mode.
- **DEPENDENCIES:** a provider + credential.
- **SOURCE FILES:** `src/lib/agent/executors.ts`, `seed.ts`.
- **CURRENT STATUS:** explicit failure in Live Mode.

### P1-6 — Frontend test coverage
- **TYPE:** testing.
- **WHY:** TD-11; UI regressions are caught late.
- **SOURCE FILES:** `src/pages/*`, `src/components/*`, `vitest.config.ts`.
- **CURRENT STATUS:** none.

### P1-7 — Retention and cascade policy
- **TYPE:** hardening.
- **WHY:** TD-12; unbounded growth and orphaned references.
- **SOURCE FILES:** `src/convex/schema.ts`, `agents.ts`.
- **CURRENT STATUS:** none.

---

## P2 — Future enhancements

### P2-1 — Docker / local runtime
- **TYPE:** feature.
- **WHY:** declared ROADMAP in `portable.ts`; needed for self-hosting.
- **SOURCE FILES:** `src/lib/agent/portable.ts`.
- **CURRENT STATUS:** declared only.

### P2-2 — Retrieval-quality evaluation + tunable Knowledge parameters
- **TYPE:** optimization.
- **WHY:** TD-15; no way to tune or measure retrieval.
- **SOURCE FILES:** `src/lib/agent/knowledge.ts`.
- **CURRENT STATUS:** fixed constants.

### P2-3 — Optional LLM-judge evaluations
- **TYPE:** feature.
- **WHY:** TD-13; phrase matching cannot assess quality.
- **SOURCE FILES:** `src/convex/evaluations.ts`.
- **CURRENT STATUS:** deterministic only.

### P2-4 — Documentation accuracy pass
- **TYPE:** documentation.
- **WHY:** TD-14; stale README count, package name, cron comments.
- **SOURCE FILES:** `README.md`, `package.json`, `src/convex/crons.ts`.
- **CURRENT STATUS:** discrepancies documented in this audit.

### P2-5 — Compliance documentation (only if a customer requires it)
- **TYPE:** documentation.
- **WHY:** no certification exists (doc 10 §11).
- **CURRENT STATUS:** NOT IMPLEMENTED.

---

## Explicit non-goals

Do not add features merely because they are plausible. There is no evidence for
billing, teams/multi-tenancy, or additional execution engines in the codebase or
the product requirements reflected in source.
