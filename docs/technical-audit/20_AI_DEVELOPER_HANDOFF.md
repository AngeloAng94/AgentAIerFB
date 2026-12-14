# 20 — AI Developer Handoff

Written for another AI coding agent (or a human) continuing AgentAIer.

## 1. READ THESE FIRST

1. `AGENTAIER_TECHNICAL_MASTER_AUDIT.md` — the entry point.
2. `docs/technical-audit/15_CAPABILITY_MATRIX.md` — what actually works.
3. `docs/technical-audit/02_SYSTEM_ARCHITECTURE.md` — how it fits together.
4. `docs/technical-audit/03_RUNTIME_DEEP_DIVE.md` — how a run actually executes.
5. `docs/technical-audit/16_KNOWN_LIMITATIONS_AND_TECHNICAL_DEBT.md` — what not to
   trust.
6. The relevant subsystem doc (07 tools, 08 knowledge, 09 LLM, 10 security,
   11 auth, 12 approvals/scheduler, 13 deployment).
7. The relevant tests under `src/lib/agent/*.test.ts` before changing behavior.

## 2. How to understand the repository

- The engine is **pure TypeScript** under `src/lib/agent/` (no Convex, no network
  in most files) — read these first; they are the contract.
- The backend is `src/convex/` — thin Convex wrappers around the engine plus
  persistence, auth, and HTTP.
- The frontend is `src/pages` + `src/components` — it only calls Convex.
- There is exactly **one execution engine**: `src/convex/runtime.ts`.

## 3. Where changes belong

| Change | Location |
|---|---|
| Runtime behavior | `src/convex/runtime.ts` (+ `runtimePersistence.ts`) |
| Architect / spec generation | `src/convex/architect.ts` (+ `src/lib/agent/normalize.ts`, `resolution.ts`) |
| Validation / resolution / compile | `src/lib/agent/validation.ts`, `resolution.ts`, `compiler.ts` |
| Convex tables / functions | `src/convex/*` + `schema.ts` |
| Frontend | `src/pages/*`, `src/components/*` |
| Tool definitions | `src/convex/seed.ts` (`TOOL_SEEDS`) |
| Tool execution | `src/lib/agent/executors.ts` |
| Knowledge | `src/lib/agent/knowledge.ts`, `src/convex/knowledge.ts` |
| Security-critical | `src/lib/agent/urlSafety.ts`, `src/convex/secretVault.ts`, `authz.ts`, `llmConfig.ts` |
| Persistence gateway | `src/convex/runtimePersistence.ts`, `enginePersistence.ts` |
| Tests | `src/lib/agent/*.test.ts` |

## 4. Commands

```bash
bun run test            # vitest run — full suite
bunx vitest run src/lib/agent/ssrf.e2e.test.ts   # one suite
bun tsc -b --noEmit     # typecheck
bun run lint            # eslint
bun convex dev --once   # codegen + validate Convex functions (always --once)
```

Rules: never hand-edit `src/convex/_generated/*`; never run interactive
`convex dev`; do not edit `.env` files (secrets go through the product's
Settings/Keys UI); never start/stop dev servers.

## 5. How to safely change specific things

- **Runtime behavior** — change `runtime.ts` only after reading
  `03_RUNTIME_DEEP_DIVE.md`; add/extend an `agentLoop`/`p0Hardening`/probe test.
  Keep the message-contract validation and the failure-step semantics intact.
- **Add a tool** — add a `TOOL_SEEDS` entry (definition) **and** an executor in
  `executors.ts` if it needs real work; add a reconciliation test. Do not hardcode
  a tool anywhere else.
- **Knowledge** — change `embedText`/`chunkText`/`retrieve` behind their existing
  signatures; add an `engine.test.ts` case. Keep retrieval as context injection.
- **Auth** — never accept an owner from the payload; add an `authz.test.ts` case.
- **Secrets/security** — route egress through `guardedHttpRequest`; never return a
  secret value to the client; add a `secrets*`/`ssrf`/`security` test.

## 6. DO NOT BREAK THESE INVARIANTS

Each invariant below was verified in source before being listed.

1. **Identity is server-derived.** `agents.create` sets `userId` from the session;
   `architect.*` call `requireUserId(ctx)`. (`agents.ts`, `architect.ts`)
2. **Client `userId`/`ownerId` cannot define authorization.** No function accepts
   them as an authority. (`authz.ts`, `runtimePersistence.ts`)
3. **Platform credentials never go to a user-controlled endpoint.**
   `llmConfig.resolveConfig` sets `platformCredentialBlocked` with reason
   `custom-endpoint`. (`llmConfig.ts`)
4. **SSRF protection stays centralized.** Egress goes through `guardedHttpRequest`.
   (`urlSafety.ts`, `executors.ts`, `llm.ts`, `runtimeNotify.ts`)
5. **Approval actions stay idempotent.** `claimResume` CAS + notification
   idempotency key. (`executions.ts`, `approvals.ts`, `approvalNotifications.ts`)
6. **Tool observations reach the LLM as proper tool messages.** Contract validated
   and repaired; `tool_call_id` preserved. (`toolMessages.ts`, `runtime.ts`)
7. **Failed tool calls never become successful observations.** `failedCallSteps`
   records an error step; `usedTool` stays `null`. (`runtime.ts`)
8. **Final output is never generically coerced into `[object Object]`.**
   `serializeFinalOutput` is used at every final-output site. (`finalOutput.ts`)
9. **Built-in reconciliation cannot overwrite custom tools.** It filters
   `isBuiltin` and never deletes. (`seed.ts`)
10. **Reconciliation cannot invent tools.** It only writes the canonical
    `TOOL_SEEDS` set. (`seed.ts`)
11. **Knowledge sources are NOT tools.** No doc-analysis tool exists; retrieval is
    runtime context injection. (`resolution.ts`, `knowledge.ts`)
12. **Knowledge retrieval remains context injection**, not a tool call.
    (`runtimeContext.ts`)
13. **Execution respects version pinning where required.** Deployments and
    schedules pin a version; `executions.create` clamps to `<= agent.version`.
    (`deployments.ts`, `schedules.ts`, `executions.ts`)
14. **Secrets never reach the client.** `secretStore` queries return no values;
    `settings.get` exposes booleans only. (`secretStore.ts`, `settings.ts`)
15. **Demo Mode is not an authentication bypass.** A demo owner is a real
    authenticated user; `admin` is always false. (`demoWorkspace.ts`)

## 7. Verification discipline

- Run the full suite (`bun run test`), typecheck, lint, and `bun convex dev --once`
  after changes touching `src/convex/`.
- Do not claim a live-provider result unless a real key was used; the smoke test is
  skipped by default.
- When code and documentation disagree, trust the code and update the doc — or
  record the discrepancy explicitly, as this audit does.

## 8. Current state in one line

315 tests pass (1 opt-in skip), typecheck clean, lint clean (19 warnings), Convex
ready; the single biggest unverified area is a real LLM provider call.
