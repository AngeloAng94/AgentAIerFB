# 16 — Known Limitations and Technical Debt

Every finding below is grounded in source. Nothing is inflated into a blocker it is
not. Format per finding: ID · TITLE · DESCRIPTION · EVIDENCE · IMPACT · CURRENT
WORKAROUND · BLOCKER? · RECOMMENDED FUTURE WORK · SOURCE FILES · TESTS.

---

## TD-01 — Provider error codes missing from the client taxonomy
- **DESCRIPTION.** `llm.ts` throws `LLM_BAD_REQUEST`, `LLM_BASE_URL_INVALID`,
  `LLM_BASE_URL_BLOCKED`, `LLM_CREDENTIAL_BLOCKED`, `LLM_REDIRECT_BLOCKED`, and
  `LLM_UNKNOWN`, but none appear in `AGENT_ERROR_CODES`.
- **EVIDENCE.** `src/lib/agent/errors.ts` (`AGENT_ERROR_CODES`) vs. the thrown codes
  in `src/convex/llm.ts` / `llmConfig.ts`.
- **IMPACT.** The UI cannot classify those failures; `parseErrorChain` falls back to
  heuristics or `EXECUTION_ERROR`, so the user may see a generic message.
- **CURRENT WORKAROUND.** Heuristics in `parseErrorChain` catch some cases.
- **BLOCKER?** NO.
- **RECOMMENDED FUTURE WORK.** Add the missing codes to `AGENT_ERROR_CODES` and
  `actionForCode`, plus i18n entries.
- **SOURCE FILES.** `src/lib/agent/errors.ts`, `src/convex/llm.ts`,
  `src/convex/llmConfig.ts`.
- **TESTS.** None asserting the full taxonomy.

## TD-02 — Version-metadata divergence (`agents.update`)
- **DESCRIPTION.** `agents.update` patches top-level `name`/`instructions`/`status`
  with no version bump and no snapshot. The compile pipeline merges
  `doc.specification` over the document, so an `instructions` edit may be
  overridden by the embedded specification.
- **EVIDENCE.** `src/convex/agents.ts` (`update`), `resolution.ts`
  (`toSpecificationInput`: `{ ...doc, ...embedded }`).
- **IMPACT.** An edit made through this path may not affect a compiled/deployed run,
  and no history is recorded.
- **CURRENT WORKAROUND.** Use `updateWithVersion` for spec-affecting edits.
- **BLOCKER?** NO (but a correctness/consistency risk).
- **RECOMMENDED FUTURE WORK.** Funnel metadata edits through a snapshot, or document
  the field precedence explicitly in the UI.
- **SOURCE FILES.** `src/convex/agents.ts`, `src/lib/agent/resolution.ts`.
- **TESTS.** None covering the precedence.

## TD-03 — Scheduler cadence: 5-minute cron vs. "every minute" comments
- **DESCRIPTION.** `crons.ts` registers `{ minutes: 5 }` for all three jobs, while
  its comment and the schema comment say "every minute".
- **EVIDENCE.** `src/convex/crons.ts`.
- **IMPACT.** A due schedule can start up to ~5 minutes late; approval expiry and
  stale recovery are also 5-minute-resolution.
- **CURRENT WORKAROUND.** None needed; behavior is safe, just later.
- **BLOCKER?** NO.
- **RECOMMENDED FUTURE WORK.** Align the interval with the documented intent (or fix
  the comments).
- **SOURCE FILES.** `src/convex/crons.ts`.
- **TESTS.** Probe suite tests the mutations with an explicit `now`, not the interval.

## TD-04 — Retrieval is lexical, not semantic
- **DESCRIPTION.** `embedText` is hashed term-frequency + light bigram, L2-normalized
  (dim 256). No neural embedding, no reranking, no retrieval-quality evaluation.
- **EVIDENCE.** `src/lib/agent/knowledge.ts`.
- **IMPACT.** Only vocabulary-overlapping chunks are retrieved; synonyms and
  paraphrases are missed.
- **CURRENT WORKAROUND.** Query wording; knowledge is supplementary context.
- **BLOCKER?** NO for MVP; YES for high-quality document QA.
- **RECOMMENDED FUTURE WORK.** Swap `embedText()` for a provider embedding behind the
  same interface; add a retrieval-quality evaluation.
- **SOURCE FILES.** `src/lib/agent/knowledge.ts`.
- **TESTS.** `engine.test.ts`.

## TD-05 — PDF ingestion unsupported
- **DESCRIPTION.** `extractTextFromFile` throws for `.pdf`; the document is recorded
  as `failed`.
- **EVIDENCE.** `src/lib/agent/knowledge.ts`; deployment data shows 1 failed PDF.
- **IMPACT.** A common document type cannot be ingested.
- **CURRENT WORKAROUND.** Convert to `.txt`/`.md`/`.csv`.
- **BLOCKER?** NO; a real product gap for document-heavy use.
- **RECOMMENDED FUTURE WORK.** Add a server-side PDF text extractor in the upload
  action.
- **SOURCE FILES.** `src/lib/agent/knowledge.ts`, `src/convex/knowledge.ts`.
- **TESTS.** `engine.test.ts` asserts the refusal.

## TD-06 — `schemaValidation: false`
- **DESCRIPTION.** The schema disables Convex's write-time field-type validation.
- **EVIDENCE.** `src/convex/schema.ts` (`{ schemaValidation: false }`).
- **IMPACT.** Type discipline depends entirely on mutations; a bug can persist a
  wrongly-typed field.
- **CURRENT WORKAROUND.** Convention + validators in mutation args.
- **BLOCKER?** NO.
- **RECOMMENDED FUTURE WORK.** Introduce per-table validators incrementally.
- **SOURCE FILES.** `src/convex/schema.ts`.
- **TESTS.** Indirect.

## TD-07 — Synchronous, in-action execution
- **DESCRIPTION.** A run (including provider calls) executes inside one Convex
  action; long runs depend on action limits and on `recoverStale` (15 min) for
  cleanup.
- **EVIDENCE.** `src/convex/runtime.ts`; `executions.ts` `STALE_RUNNING_MS`.
- **IMPACT.** Very long runs may be cut off; recovery is 5-minute-resolution.
- **CURRENT WORKAROUND.** Keep runs short; max iterations cap.
- **BLOCKER?** NO for typical runs.
- **RECOMMENDED FUTURE WORK.** Move long executions to a stepped/queued model.
- **SOURCE FILES.** `src/convex/runtime.ts`, `src/convex/executions.ts`.
- **TESTS.** `agentLoop.e2e`.

## TD-08 — Live-provider verification gap
- **DESCRIPTION.** No real provider completion has ever been executed in this audit
  environment; no `LLM_API_KEY` exists.
- **EVIDENCE.** `bunx convex env list` (no `LLM_API_KEY`); the opt-in smoke test is
  skipped.
- **IMPACT.** Real OpenAI behavior (latency, tool-call format variants) is unproven
  here.
- **CURRENT WORKAROUND.** Scripted provider tests.
- **BLOCKER?** YES for a production go-live claim.
- **RECOMMENDED FUTURE WORK.** Provide a key and run the smoke test.
- **SOURCE FILES.** `src/convex/llm.ts`; `zz_audit_probe.test.ts`.
- **TESTS.** `REAL PROVIDER SMOKE` (NOT EXECUTED).

## TD-09 — `getExecutor` silent mock fallback
- **DESCRIPTION.** An unknown executor id resolves to `mockExecutor`, which produces
  demo output.
- **EVIDENCE.** `src/lib/agent/executors.ts` (`getExecutor`).
- **IMPACT.** A registry typo could record mock output as a real tool result.
- **CURRENT WORKAROUND.** Reconciliation pins canonical executor ids for built-ins.
- **BLOCKER?** NO.
- **RECOMMENDED FUTURE WORK.** Fail closed (`TOOL_NOT_EXECUTABLE`) for an unknown
  executor in Live Mode.
- **SOURCE FILES.** `src/lib/agent/executors.ts`, `src/convex/registry.ts`.
- **TESTS.** `engine.test.ts`.

## TD-10 — Real notification/email delivery not implemented
- **DESCRIPTION.** `notifyExecutor.live === false`; Live Mode returns an explicit
  "configure a provider" failure. Email is declarative.
- **EVIDENCE.** `src/lib/agent/executors.ts`.
- **IMPACT.** The Email Sender tool cannot actually send in Live Mode.
- **CURRENT WORKAROUND.** Approval notifications use a webhook instead.
- **BLOCKER?** NO.
- **RECOMMENDED FUTURE WORK.** Wire the executor to the configured provider.
- **SOURCE FILES.** `src/lib/agent/executors.ts`, `seed.ts`.
- **TESTS.** `engine.test.ts`.

## TD-11 — No frontend test coverage
- **DESCRIPTION.** No component/page tests; UI behavior is asserted only through
  Convex function tests.
- **EVIDENCE.** `vitest.config.ts` includes only `src/**/*.test.ts` under the engine
  layer; no DOM test environment.
- **IMPACT.** UI regressions are caught late.
- **CURRENT WORKAROUND.** Manual use.
- **BLOCKER?** NO.
- **RECOMMENDED FUTURE WORK.** Add a jsdom/React Testing Library layer for critical
  flows.
- **SOURCE FILES.** `src/pages/*`, `src/components/*`.
- **TESTS.** None.

## TD-12 — No data retention / cascade policy
- **DESCRIPTION.** No TTL purge/archival; `agents.remove` does not cascade to
  executions, knowledge, schedules, or deployments.
- **EVIDENCE.** `src/convex/schema.ts`, `agents.ts` (`remove`).
- **IMPACT.** Storage grows unbounded; orphaned references can remain.
- **CURRENT WORKAROUND.** Manual deletion per resource.
- **BLOCKER?** NO.
- **RECOMMENDED FUTURE WORK.** Define retention + cascade behavior.
- **SOURCE FILES.** `src/convex/agents.ts`, `schema.ts`.
- **TESTS.** None.

## TD-13 — Evaluation is deterministic phrase matching
- **DESCRIPTION.** `evaluations.ts` uses word/phrase matching, not an LLM judge.
- **EVIDENCE.** `src/convex/evaluations.ts`.
- **IMPACT.** Evaluation cannot assess meaning/quality.
- **CURRENT WORKAROUND.** None.
- **BLOCKER?** NO.
- **RECOMMENDED FUTURE WORK.** Optional LLM-judge evaluation.
- **SOURCE FILES.** `src/convex/evaluations.ts`.
- **TESTS.** `v1Hardening.e2e`.

## TD-14 — Documentation discrepancies
- **DESCRIPTION.** README says "210 tests" (actual 316 collected); comments say
  "every minute" (actual 5); `package.json` name is `vite-template`.
- **EVIDENCE.** `README.md`, `src/convex/crons.ts`, `package.json`.
- **IMPACT.** Misleads a new developer.
- **CURRENT WORKAROUND.** This audit is the corrected record.
- **BLOCKER?** NO.
- **RECOMMENDED FUTURE WORK.** Update the stale docs/name.
- **SOURCE FILES.** `README.md`, `crons.ts`, `package.json`.
- **TESTS.** —.

## TD-15 — Fixed Knowledge parameters
- **DESCRIPTION.** Chunk size (900), overlap (150), dim (256), topK (4), minScore
  (0.02) are constants with no tuning surface.
- **EVIDENCE.** `src/lib/agent/knowledge.ts`.
- **IMPACT.** No way to tune retrieval quality per corpus.
- **CURRENT WORKAROUND.** None.
- **BLOCKER?** NO.
- **RECOMMENDED FUTURE WORK.** Expose retrieval parameters.
- **SOURCE FILES.** `src/lib/agent/knowledge.ts`.
- **TESTS.** `engine.test.ts`.

## TD-16 — Hosted cron / OTP / real notifications unobserved
- **DESCRIPTION.** The hosted Convex scheduler, real email OTP delivery, and real
  third-party notification delivery were not observed from this environment.
- **EVIDENCE.** No browser session; tests use an explicit `now` and a local
  receiver.
- **IMPACT.** These paths are code-implemented and unit/integration tested but NOT
  LIVE VERIFIED.
- **CURRENT WORKAROUND.** —
- **BLOCKER?** YES for a "fully live verified" claim.
- **RECOMMENDED FUTURE WORK.** Run in a real environment with a browser and a
  receiver.
- **SOURCE FILES.** `src/convex/crons.ts`, `auth/emailOtp.ts`, `runtimeNotify.ts`.
- **TESTS.** Local equivalents only.

---

## Not blockers — explicitly noted

- The `.pdf` refusal, no Docker runtime, and no compliance certification are
  **documented limitations**, not defects. They should be communicated as such.
- The 5-minute cron delay and the lexical retrieval are safe-but-limited, not
  broken.
