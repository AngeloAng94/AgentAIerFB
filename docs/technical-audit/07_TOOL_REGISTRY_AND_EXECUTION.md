# 07 — Tool Registry and Execution

## 1. The mandatory distinction: CAPABILITY vs TOOL vs KNOWLEDGE SOURCE vs EXECUTOR

These are four different things and the code treats them as such. Getting them
confused is exactly what caused the `document_analysis` incident ( §6).

| Concept | What it is | Where it lives | Identifier |
|---|---|---|---|
| **CAPABILITY** | a high-level thing an agent can do (`llm`, `web_research`, `http_api`, `scheduler`, `notification`, `database`, `local_runtime`, `physical_world`) | `src/lib/agent/feasibility.ts` (`capabilitySnapshotFromTools`) | capability id |
| **TOOL** | a *registered, named, executable* operation with an input schema | `tools` table via `seed.ts`; `registry.ts` | `toolId` = name lowercased with `_` |
| **KNOWLEDGE SOURCE** | an agent-scoped document corpus retrieved automatically and injected into context | `knowledgeDocuments` / `knowledgeChunks`; `knowledge.ts` | document/chunk id |
| **EXECUTOR** | the code that performs a tool's side effect | `src/lib/agent/executors.ts` (`getExecutor`) | `"mock" \| "http" \| "web_search" \| "scheduler" \| "notify"` |

**KNOWLEDGE SOURCES ARE NOT TOOLS.** The runtime retrieves knowledge itself and
inserts it into the LLM context; there is no tool for "read the document". The
Architect prompt states this and the registry gate enforces it.

## 2. Built-in tool inventory (`TOOL_SEEDS`, `src/convex/seed.ts`)

| NAME | ID | built-in | executor | executable | enabled behavior | input schema (key fields) | output | permissions | risk | approval | network |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Web Search | `web_search` | yes | `web_search` | **true** | real DuckDuckGo results page; empty result set = FAILED search | `query` (required, non-empty) | `{ query, count, results[] }` | `read-only` | read | no | HTTPS (duckduckgo) |
| HTTP API | `http_api` | yes | `http` | **true** | real guarded HTTP request | `method` (GET/POST/PUT/DELETE), `url` (required) | `{ status, data, finalUrl, redirects }` | `read-only`, `read-create` | low | no | HTTPS/HTTP (allowlisted) |
| Scheduler | `scheduler` | yes | `scheduler` | **true** | Live: runtime persists a real schedule the cron fires | `schedule`, `task` (required) | schedule id + next run | `read-only` | read | no * | none (state only) |
| AWS Cost Explorer | `aws_cost_explorer` | yes | `mock` | false | Demo payload only | `timePeriod` (required) | representative breakdown | `read-only` | read | no | none |
| Email Sender | `email_sender` | yes | `notify` | false | Demo payload; Live returns explicit "configure a provider" failure | `to`, `subject`, `body` (required) | message id / status | `read-create` | medium | **yes** | none wired |
| ServiceNow API | `servicenow_api` | yes | `mock` | false | Demo payload only | `table`, `method` (required) | records + count | `read-only`, `read-modify` | medium | no | none |
| CRM Lookup | `crm_lookup` | yes | `mock` | false | Demo payload only | `entity` (required) | records | `read-only` | read | no | none |

\* The Scheduler *tool* row has `requiresApproval: false`, but the runtime applies
a separate scheduler gate (`schedulerRequiresApproval()`, default **true**), so an
agent cannot unilaterally start recurring work.

Executors actually wired for real work: `http`, `web_search`, `scheduler`
(`isExecutableTool` returns true only for these three executor ids). `mock` and
`notify` are not executable in Live Mode.

## 3. Registry construction

- `registry.toRegistryEntry(row)` → `toolId = row.name.toLowerCase().replace(/\s+/g,"_")`,
  plus `requiresConfiguration` via `requiresConfigurationFor(row)`.
- `registry.buildRegistry(rows)` maps rows → entries; used by `architect.ts`,
  `deploymentContext.ts`, `preflight.ts`, `runtimeContext.ts`.
- `requiresConfigurationFor`: `executable:true` → `[]`; `notify` →
  `["notification-provider"]`; `http`/`web_search`/`scheduler` → `[]`; otherwise
  `["live-credentials"]`.
- `seed.builtinRegistryEntries()` builds the same entries **without touching the
  database**, for read-only contexts (queries).

## 4. Reconciliation (`seed.ts`)

Seeding is a **reconciliation**, not a one-time insert:

- For every canonical `TOOL_SEEDS` entry: create if absent, else patch
  field-by-field to the current definition.
- `CANONICAL_FIELDS` = description, category, inputSchema, outputSchema,
  permissions, riskLevel, requiresApproval, executor, executable, mockResponse.
- `enabled` is deliberately **not** canonical: an explicitly disabled built-in is
  never silently re-enabled. `isBuiltin` and `name` are the row's identity and are
  not patchable.
- Nothing is deleted; custom (non-builtin) tools are never touched; duplicates are
  never created; an already-matching row is not written.
- `builtinToolPatch` returns `{}` when the row matches (observable idempotency).

Two entry points share one implementation (`reconcileBuiltinToolsIn`):

- `seedTools` (mutation) — requires an authenticated user; used by the Tools page
  and by the Architect actions.
- `reconcileBuiltinTools` (internalMutation) — server-only; the runtime calls it at
  the start of every execution. It cannot create or delete custom tools.

`seedToolsIfEmpty` is a backwards-compatible alias for `seedTools`.

## 5. Resolution, execution, failure semantics

- **Dependency resolution** (`resolveToolDependencies`) resolves declared tools and
  workflow `toolId` references against the registry:
  - unknown → `TOOL_NOT_FOUND` (blocking);
  - registry-disabled → `TOOL_NOT_ENABLED` (blocking);
  - needs configuration in Live Mode → `TOOL_NOT_CONFIGURED` (blocking only when
    *nothing* the workflow needs can run);
  - a workflow-required tool is auto-enabled (`TOOL_AUTO_ENABLED` warning).
- **Lookup / id normalization** — `findRegistryTool` matches case-insensitively and
  slug-tolerantly; `slugify` is the shared rule.
- **Argument validation** — `toolArgumentViolation` (via `toolSchema.ts`) rejects a
  call whose required arguments are missing, *before* execution (this is how an
  empty `web_search` call is refused).
- **Execution** — `runTool(executor, input, ctx, maxRetries)` wraps the executor in
  a timeout and retries only when the executor declares the call retryable
  (idempotent HTTP methods, web search). A timed-out POST is **not** retried.
- **Failure** — the runtime records an error step + an observation step with code
  `TOOL_TIMEOUT` or `TOOL_FAILED`, and `usedTool` stays `null`. After 2 failures of
  the same tool the loop throws `TOOL_EXECUTION_FAILED`.
- **No fabricated success** — a web search that returns zero results is reported as
  `WEB_SEARCH_NO_RESULTS` (a failure), never as an empty success.

## 6. The resolved `document_analysis` incident

**SYMPTOM.** A real generation produced a "Document Analysis Assistant"
specification that referenced a `document_analysis` tool. No such tool exists in
the registry. The agent could not run (`TOOL_NOT_FOUND`), yet it had been
persisted, so the user saw an unrunnable agent with a confusing error.

**FORENSIC INVESTIGATION.** The specification was produced by the Architect's
model, which emitted a tool id from the "read/analyze documents" concept instead
of a registry tool. The persisted agent WAS created; validation/resolution/
readiness only *report* the mismatch because they run after persistence.

**EXACT ROOT CAUSE.** A prompt instruction ("use tool ids from AVAILABLE TOOLS") is
not enforcement. The model treated document analysis — a **knowledge** capability,
not a tool — as a tool. Nothing between generation and persistence could stop it.

**WHY THE PREVIOUS ARCHITECTURE ALLOWED IT.** Specification generation was the only
stage with the registry in hand, but it performed no post-generation validation of
the model's references. Every downstream stage runs after `agents.create`, so it
could only report, never prevent.

**CORRECT INTENDED ARCHITECTURE.** Knowledge sources are not tools. Document
retrieval is context injection performed by the runtime; it must never be modeled
as a tool call.

**IMPLEMENTED FIX.**

1. The Architect prompt gained explicit rules: tool ids must exist in the available
   list; never invent/rename/substitute; knowledge sources are not tools; never
   substitute one capability for another.
2. A **registry gate** (`dropUnresolvedToolReferences`, `resolution.ts`) runs as the
   last step of `generateSpecification`: every declared tool and workflow `toolId`
   that no registry entry can satisfy is **removed** (never substituted, never
   invented into the registry). A `tool_call` step that loses its reference is
   downgraded to `reasoning`. The removed references are returned in `droppedTools`
   so the user is told the capability is unavailable.

**REGRESSION TESTS.** `src/lib/agent/architectToolReferences.e2e.test.ts` (6 tests).

**REMAINING LIMITATION.** The gate removes references; it cannot teach the model to
describe the missing capability better. If a user genuinely needs a real document
tool, none exists — only the knowledge corpus.

## 7. The Web Search backend correction (related incident)

- **SYMPTOM.** Valid queries returned `results: []` and were recorded as successful
  searches; the model then answered "could not retrieve information".
- **ROOT CAUSE.** The executor used DuckDuckGo's *instant-answer* API
  (`api.duckduckgo.com/?q=…&format=json`), which answers entity questions, not web
  searches, and returns an empty document for topical queries.
- **FIX.** The executor now uses the HTML results endpoint
  (`https://html.duckduckgo.com/html/`), parses ranked anchors/snippets
  (`parseSearchResults`), unwraps the redirect (`unwrapSearchResultUrl`), and
  reports zero results as `WEB_SEARCH_NO_RESULTS`.
- **TESTS.** `webSearchLiveProtocol.e2e.test.ts`, `webSearchArguments.e2e.test.ts`.

## 8. Limitations

- `getExecutor()` falls back to `mockExecutor` for an unknown executor id (TD-09).
- `notify` and `mock` are not executable in Live Mode.
- No custom-tool *executor* authoring path exists: a user can register a tool
  definition, but a new executor requires code in `executors.ts`.
- Scheduler tool row `requiresApproval:false` is a documentation-vs-behavior nuance:
  the runtime gate makes it approval-required by default.
