# AgentAIer — AI Agent Operating System by ANTHERA

AgentAIer turns a natural-language description into a real, runnable AI agent and
operates it: specification, validation, compilation, execution, approvals,
knowledge, versioning and evaluation all run on the existing Convex backend.

## Architecture

```
Natural language
   ↓  Agent Architect (LLM, or Demo Mode mock when no provider is configured)
AgentSpecification      src/lib/agent/spec.ts + normalize.ts
   ↓  Validation          src/lib/agent/validation.ts   (✓ valid / ⚠ warning / ✕ error)
   ↓  Dependency Resolution  src/lib/agent/resolution.ts  (workflow step → tool → exists → enabled → configured)
   ↓  Compiler            src/lib/agent/compiler.ts     (registry bindings + permission decisions)
Agent Runtime           src/convex/runtime.ts         (ONE iterative loop: LLM turn → tool → permission/approval
                                                      → execute → observation → LLM turn → … → final answer)
   ↓  Tool Registry        src/convex/seed.ts (definitions) + src/lib/agent/executors.ts (executors)
   ↓  Knowledge            src/lib/agent/knowledge.ts  + src/convex/knowledge.ts
   ↓  Approvals / guardrails   src/convex/approvals.ts
   ↓  Persistence (Convex)  agents, agentVersions, executions, executionSteps, approvals,
                            knowledgeDocuments, knowledgeChunks, evaluations, tools, settings, schedules
   ↓  Evaluation / monitoring  src/convex/evaluations.ts (deterministic pass/fail)
   ↓  Scheduler            src/convex/schedules.ts + src/convex/crons.ts
                            (real cron trigger every minute → the SAME runtime, origin "schedule")
   ↓  Deployment           src/convex/deployments.ts  (pins an IMMUTABLE version to an environment)
   ↓  Public execution API src/convex/http.ts + src/convex/publicApi.ts
                            (POST /v1/deployments/{id}/run → the SAME runtime)
   ↓  Export / Import       src/lib/agent/portable.ts (`.agentai` package, never a secret)
   ↓  Agent Guide           src/lib/agent/guide.ts   (docs from the pinned, real specification)
```

Layering is enforced: UI pages never contain agent logic; the engine in
`src/lib/agent/` is pure TypeScript and shared by the backend and the tests; all
Convex functions resolve identity with `getAuthUserId` and check ownership
(`src/convex/authz.ts`).

## Demo Mode vs Live Mode

- **Demo Mode** uses mock LLM responses (`src/convex/demo.ts`) and demo tool
  payloads. It is explicitly labelled in the UI and never presented as real data.
- **Live Mode** uses the provider configured in *Settings → AI Configuration*
  (OpenAI or any OpenAI-compatible endpoint). API keys are stored server-side and
  are never returned to the client; Test Connection reports `Connected` or an
  explicit error.
- Live Mode failures are **never** silently downgraded to Demo Mode: missing key,
  401/403, 429, 5xx, timeouts and empty completions surface as coded errors
  (`LLM_NOT_CONFIGURED`, `LLM_AUTH`, `LLM_RATE_LIMIT`, `LLM_SERVER_ERROR`,
  `LLM_TIMEOUT`, `LLM_NETWORK`, `LLM_BAD_RESPONSE`).

## Agent loop (iterative, not one-shot)

The runtime iterates: the model answers one turn at a time with either a single
tool call or the final answer, and every tool result goes back to it (a
single-shot multi-step plan is still accepted for compatibility, and its tool
results are fed back the same way):

```
LLM turn → tool call → permission check → approval gate → tool execution
         → observation → LLM turn (the observation is now in the conversation)
         → next tool call OR final answer
```

- Tool results are appended to the conversation as observations **before** the
  next model turn, so the final answer is always produced with the real results in
  context. `src/lib/agent/agentLoop.e2e.test.ts` proves it with a canary value
  (`CANARY_RESULT_8472`) that the model can only know because the tool told it — a
  runtime that answered from the first turn fails that test.
- The model can call several tools in sequence (observation A → tool B →
  observation B → answer) and can finish without any tool.
- The loop is bounded by `limits.maxIterations` (compiled from the specification,
  default 12). Reaching the limit fails the run explicitly with `MAX_ITERATIONS` —
  never a fabricated answer.
- Permissions, approval gates, executors, the trace, `toolIdsUsed`, Demo/Live Mode
  and pinning to `agentVersionId` behave identically inside the loop: there is
  still exactly one runtime, one resolution, one compiler and one approvals model.
- **Approval is idempotent.** Resuming a paused run claims the gate atomically
  (`executions.claimResume`), so concurrent, retried or replayed approvals execute
  the approved tool at most once — verified by a concurrency test that counts real
  side effects on a local HTTP tool server.

## Scheduler (real triggers)

Schedules are persisted (`schedules` table) and fired by a Convex cron
(`src/convex/crons.ts`) that calls `schedules.tick` every minute:

```
schedule (agent + pinned version + cadence + input + mode)
   ↓  cron: schedules.tick        claims every due occurrence atomically
   ↓  internal.runtime.runForSchedule
execution (origin: "schedule") — the SAME runtime, pinned to the version it fired with
```

- Cadences: `every N minutes`, `hourly`, `daily HH:MM`, or cron `M H * * *`.
  Unsupported expressions are refused (`SCHEDULER_INVALID_SCHEDULE`), never guessed.
- Cost guards: the cadence floor is **15 minutes** (`AGENTAIER_MIN_SCHEDULE_MINUTES` may
  only raise it), one account may own at most **25 schedules** (`SCHEDULER_LIMIT_REACHED`),
  a scheduled run may not create another recurrence (`SCHEDULER_RECURSION_REFUSED` unless
  `AGENTAIER_ALLOW_SCHEDULE_RECURSION=1`), and the **Scheduler tool requires human approval**
  by default (`AGENTAIER_SCHEDULER_REQUIRE_APPROVAL=0` waives it explicitly).
- Cost guards also cover the API surface: deployment-API runs and in-product runs share a
  per-owner hourly budget (600), the deployment API additionally caps bursts (60/minute), and
  exceeding either is an explicit `RATE_LIMIT_EXCEEDED` (HTTP **429**) before anything runs.
- An occurrence can never run twice (the next run is advanced *before* the work is
  scheduled) and a disabled schedule never fires — both covered by tests.
- The **Scheduler tool** creates a real schedule when the agent calls it in Live
  Mode — from the Test Lab, from a deployment run or from another scheduled run
  (the owner is always re-checked server-side); the observation carries the real
  schedule id. In Demo Mode it uses the labelled mock payload: a simulation never
  creates product state. The tool is therefore reported as wired/executable, not as
  "needs configuration".
- The Agent Studio exposes this in its **Schedules** tab (create, enable/disable,
  delete, next/last run, last result and last error).

## Outbound security (SSRF-safe HTTP)

Every outbound request a tool makes goes through one guard
(`src/lib/agent/urlSafety.ts`), and the executor never calls `fetch` directly:

- **Scheme + shape**: only `http`/`https`, no embedded credentials, no malformed URL.
- **Address class**: loopback, `localhost`, RFC1918 (`10/8`, `172.16/12`, `192.168/16`),
  link-local, `169.254.169.254` / cloud metadata, CGNAT/IETF-reserved, IPv6 loopback
  (`::1`), unique-local (`fc00::/7`) and link-local (`fe80::/10`) are refused, as is
  IPv4-mapped IPv6 that hides a private v4 address.
- **DNS**: the hostname is resolved and **every** answer is classified; a public name
  that resolves to a private address is blocked, and a DNS failure fails closed.
- **DNS rebinding**: the validated address is pinned and the request connects to that
  exact address (with the original `Host`/SNI preserved), so a second, malicious answer
  is never used.
- **Domain allowlist**: `AGENT_HTTP_ALLOWLIST` (comma/space separated; exact host,
  subdomain, wildcard, optional port). When it is set, a host that is not on it is blocked.
  Private space is never reachable implicitly: `AGENT_HTTP_ALLOW_PRIVATE=1` opens it
  explicitly for trusted local deployments. `AGENT_HTTP_MAX_REDIRECTS` caps the chain.
- **Writes need consent**: `POST`/`PUT`/`PATCH`/`DELETE` are refused
  (`URL_WRITE_NOT_ALLOWED`) unless the destination is explicitly on the allowlist or the
  exact call was approved by a human; `AGENT_HTTP_ALLOW_WRITE_METHODS=1` is the explicit
  operator escape hatch. A timed-out write is **never retried** (a retry re-sends the
  request, and a timeout does not prove it never arrived); only idempotent methods may repeat.
- **Redirects**: followed manually, one hop at a time, with the full validation
  (allowlist included) re-applied to every destination — a redirect into a blocked
  target is refused, and the chain and response size are capped.
- **LLM provider endpoint**: the configured LLM base URL goes through the same
  classification before the first request — a loopback/private target is refused with
  `LLM_BASE_URL_BLOCKED` unless `AGENT_LLM_ALLOW_PRIVATE=1`. The deployment-wide
  `LLM_API_KEY` is only ever paired with the operator's own endpoint or the real OpenAI
  endpoint, never with a base URL a user typed (`LLM_CREDENTIAL_BLOCKED`); a user's own key
  is what makes a custom OpenAI-compatible endpoint usable.

Blocked targets produce coded errors (`URL_NOT_ALLOWED`, `URL_WRITE_NOT_ALLOWED`, `SSRF_*`,
`LLM_BASE_URL_BLOCKED`, …) instead of silent network attempts.

## Secrets encrypted at rest

Every persisted third-party credential (LLM API key, integration credentials,
approval-notification webhook) lives in ONE table (`secrets`) as `valueCipher`, never in
`settings`, an agent row, a trace or a log:

- **AES-256-GCM** with a random 96-bit IV per value and the auth tag stored alongside the
  ciphertext (`v1.<iv>.<tag>.<ct>`), so tampering fails to decrypt instead of yielding garbage.
- The key is derived (HKDF-SHA256, purpose-bound) from the deployment variable
  `AGENTAIER_ENCRYPTION_KEY`. It is **never** hardcoded, never stored in the database, never
  returned by a query and never logged. A missing/weak key **fails closed** — there is no
  "store it in the clear" fallback and no development default.
- Only the owner can write a secret (`settings.save` derives the owner from the session) and
  only the owner can see that one exists. The plaintext is produced solely inside the runtime
  path for that owner, for the duration of the call.
- A legacy plaintext `settings.llmApiKey` row is migrated on save and removed from the row.
- Credentials are **normalized at every boundary** (Settings UI → `settings.save` → vault
  read → provider transport): copy/paste whitespace and invisible formatting (line breaks,
  tabs, zero-width space/joiner/non-joiner, word joiner, BOM, soft hyphen) are stripped, and
  the visible characters of the key are never altered. Anything that still cannot be sent as
  an HTTP header value is refused with `LLM_KEY_INVALID_FORMAT` and a value-free message —
  never with the underlying HTTP client's `Invalid character in header content` error.
- If `AGENTAIER_ENCRYPTION_KEY` is missing, saving fails closed with
  `SECRET_KEY_NOT_CONFIGURED` and Settings shows an explicit banner (`settings.get` exposes
  `secretStorageConfigured`) instead of letting a save fail silently.

Note: **deployment API keys** are a different mechanism and are unchanged — they are stored
as a SHA-256 hash with a `prefix`/`last4` for display and are never recoverable.

## Approval notifications

A pending gate is not just internal state: it is delivered to a real channel and audited.

- Flow: `WAITING_APPROVAL → notification → human → approve/reject → resume/cancel`. The
  notification is a real webhook `POST` (URL from the owner's encrypted secret) carrying
  `event: "approval.required"`, the approval/execution/agent ids, the tool, the reason,
  `expiresAt`, an idempotency key and an in-product deep link
  (`productPath`) where a human decides. It is signed with an HKDF-derived HMAC-SHA256
  (`x-agentai-er-signature`, plus `x-agentai-er-event` / `x-agentai-er-idempotency-key`)
  so the receiver can verify the origin.
- **Auditability**: every attempt is a row in `approvalNotifications` (channel, destination
  host, status, HTTP status, coded detail, timestamps) — "was the human really told?" is
  answered from the database, not from logs. The full webhook URL stays encrypted in the vault.
- **Idempotency**: one gate produces at most one delivery (`beginDelivery` reuses the existing
  row); a retry is a no-op, and delivering never blocks the gate.
- **Expiration**: every approval carries `expiresAt` (default 24h) and a cron sweep closes an
  unanswered gate, so a paused run can never wait forever.
- **Authorization**: reading the trail and deciding an approval both require owning the
  execution.

## Deploy, Export & Agent Guide

- A **Deployment** is a first-class, persisted entity that pins one *immutable*
  agent version (`agentVersions` row) to an environment (`production`/`staging`/
  `development`) with a status (`deployed`/`disabled`/`failed`). Editing the agent
  creates a new version and **never** moves a live deployment: only an explicit
  redeploy re-pins it. Deployment is deliberately separate from the agent
  definition so future targets can be added without touching the runtime.
- The **public execution API** is a thin adapter over the existing engine:
  `POST /v1/deployments/{deploymentId}/run`, `POST /v1/webhooks/{deploymentId}`,
  `GET /v1/executions/{executionId}` and `GET /v1/health`. A run goes
  API → deployment → pinned version → `runtime.runForDeployment` → Compiler →
  Tool Registry → the **same** Runtime, approvals and persistence the Test Lab
  uses. There is no second execution engine.
- **API keys** are deployment-scoped, generated server-side, returned once and
  stored only as a SHA-256 hash; no query ever returns the hash or secret.
  Revoke/rotate take effect immediately.
- **Demo vs Live is never silently switched**: a deployment snapshots its mode,
  and Live without a usable credential returns `LLM_NOT_CONFIGURED` (persisted as
  a failed execution) instead of a mock result.
- **Export** produces a real `.agentai` package (spec, permissions, tools,
  manifest, `.env.example` template and the Agent Guide) with no secret values,
  and **import** round-trips it into a brand-new agent that passes validation.
- Every deployment/export has an automatically generated **Agent Guide**
  (README, user/admin/developer guides, HTML, integration snippets) built from the
  *actual* pinned specification and deployment configuration.

## Knowledge / RAG

Upload → text extraction → chunking → embedding → vector storage → retrieval →
context injection is implemented and persisted in Convex (`knowledgeDocuments`,
`knowledgeChunks`). The UI distinguishes *configured* knowledge from knowledge
that is actually *retrievable*.

**Retrieval is local/basic vector retrieval** (cosine similarity over deterministic
hashed term-frequency vectors, `src/lib/agent/knowledge.ts`). It is lexical, not
semantic, and it is **not** production semantic embedding. Swapping in a provider
embedding only requires replacing `embedText()`. PDF ingestion is not supported in
this build (clear error, no fake result).

## Tool system

Tool **definitions** live in the registry (`tools` table, seeded from
`src/convex/seed.ts`); tool **executors** live in `src/lib/agent/executors.ts`
(`mock`, `http`, `web_search`, `scheduler`, `notify`). The runtime resolves tools
only through the compiled registry bindings — no tool is hardcoded in the runtime —
and refuses anything the agent's permission mode does not cover. Adding a real
connector means adding an executor and a definition, without touching the runtime.

`seedTools` is an **idempotent reconciliation**, not a one-shot seed: for every built-in
tool it creates the row if it is missing and otherwise patches only the canonical fields
(description, category, schemas, permissions, risk level, approval flag, executor,
executable, mock response) to the current definition. So a deployment seeded by an older
release picks up the current `executor`/`executable` values on the next Architect or
Toolbox request — no manual database migration — while `enabled` is preserved (a built-in
tool an administrator disabled is **never** silently re-enabled), custom/non-builtin tools
are never touched, duplicates are never created and a row that already matches is not
written. The Architect capability gate derives capabilities from this registry only, and
distinguishes "this deployment has no such tool" from "the registry has the tool but it is
not currently executable/enabled".

## Toolchain & setup

This project uses the following tech stack:
- Vite
- Typescript
- React Router v7 (all imports from `react-router` instead of `react-router-dom`)
- React 19 (for frontend components)
- Tailwind v4 (for styling)
- Shadcn UI (for UI components library)
- Lucide Icons (for icons)
- Convex (for backend & database)
- Convex Auth (for authentication)
- Framer Motion (for animations)
- Three js (for 3d models)

All relevant files live in the 'src' directory.

Use bun for the package manager.

## Verification & limits- Run `bun run test` (vitest, 210 tests): engine unit tests, Demo-Mode scenario
  tests, authorization/security tests, the tool-dependency-resolution suite
  (`src/lib/agent/toolResolution.test.ts`: TOOL_NOT_FOUND / TOOL_NOT_ENABLED /
  TOOL_NOT_CONFIGURED, Demo Mode without a key, LLM_NOT_CONFIGURED and LLM_AUTH),
  the release-gate end-to-end suite (`src/lib/agent/pipeline.e2e.test.ts`), the
  deployment/export/guide release-gate suite (`src/lib/agent/deployment.e2e.test.ts`),
  the agent-loop/observation suite (`src/lib/agent/agentLoop.e2e.test.ts`), the
  approval-idempotency + scheduler suite (`src/lib/agent/p0Hardening.e2e.test.ts`),
  the SSRF/allowlist suite (`src/lib/agent/ssrf.e2e.test.ts`), the secret-vault suite
  (`src/lib/agent/secretsAtRest.e2e.test.ts`), the approval-notification suite
  (`src/lib/agent/approvalNotification.e2e.test.ts`) and the consolidated security
  regression suite (`src/lib/agent/p0SecurityRegression.e2e.test.ts`).
  Every e2e suite runs the real Convex functions against an in-process backend
  (`convex-test`) — the deployment suite also drives the real HTTP surface via
  `t.fetch("/v1/…")` — including Live Mode against a local OpenAI-compatible
  provider, a local HTTP tool server for real side effects, and cross-user
  isolation checks.
- Commands for a release gate: `bun run lint`, `bunx tsc -b --noEmit`,
`bunx convex dev --once`, `bun run test`, `bun run build`.

Current limits (intentional, not hidden):

- Retrieval is local/basic vector retrieval, not semantic production embeddings.
- Scheduling is real (persisted schedules + a Convex cron trigger that runs the
  same runtime), but it is this deployment's own scheduler: a missed occurrence is
  not back-filled (the next run is recomputed from the cadence).
- Approval notifications use a **webhook** channel (no built-in email provider): the
  owner configures one URL, and delivery requires the deployment's encryption key so the
  target stays encrypted at rest. Without a configured channel the gate is recorded as
  `skipped` and the run still proceeds to be decided (it never pretends to have notified).
- The outbound guard is applied to the HTTP-backed tools (`http_api`, `web_search`,
  notification webhooks). A new outbound integration must call the same guard.

- Agent memory is not implemented (an optional `memoryContext` field exists but no
  persistent store is wired).
- AWS Cost Explorer, ServiceNow and CRM tools are demo executors, not real
  connectors; `http` and `web_search` are real executors.
- Evaluations are deterministic/rule-based (expected phrases must appear in the
  output) — there is no LLM-as-a-judge grading.
- The `notify` tool requires a configured provider; without one, Live Mode fails
  explicitly instead of pretending to deliver. Approval notifications are a separate,
  implemented channel (see "Approval notifications").
- The only deployment target implemented is the AgentAIer / Convex runtime itself
  (the public API is served by this deployment's HTTP routes). Arbitrary
  third-party cloud hosting is **not** implemented; the Deployment entity is kept
  independent of the agent definition so future targets can be added.
- The app requires Convex (cloud backend); there is no standalone desktop build.

## Setup

This project is set up already and running on a cloud environment, as well as a convex development in the sandbox.

## Environment Variables

The project is set up with project specific CONVEX_DEPLOYMENT and VITE_CONVEX_URL environment variables on the client side.

The convex server has a separate set of environment variables that are accessible by the convex backend.

Currently, these variables include auth-specific keys: JWKS, JWT_PRIVATE_KEY, and SITE_URL.

## Authentication model & trust boundary (V1.0)

The authoritative identity boundary of this deployment, in one place:

- **Provider (authoritative issuer):** sign-in is **email OTP only**
  (`src/convex/auth.ts` → `src/convex/auth/emailOtp.ts`). A session exists only for an
  account backed by a **verified email address**, so "one mailbox = one identity =
  one quota" — repeating "try the product" cannot mint fresh accounts.
- **Token validation:** the deployment issues its own tokens and validates them
  through OIDC discovery on `CONVEX_SITE_URL` (`applicationID: "convex"`). Federated
  tokens are accepted **only** from the pinned freebuff issuer with
  `applicationID: "vly-convex"`, `algorithm: "RS256"` against its published JWKS
  (`src/convex/auth.config.ts`). There is no client-controlled issuer, no unsigned
  token path and no insecure fallback.
- **Anonymous / guest authentication has been REMOVED for V1.0.** The `Anonymous`
  provider is no longer registered (it cannot be called: the sign-in action reports
  it as unconfigured), `Continue as Guest` no longer exists in the UI, and — because
  a session minted while the provider existed could still be replayed —
  `authz.requireUserId` **refuses any account row flagged `isAnonymous`** exactly
  like "no session at all" (queries/mutations read the row directly; actions resolve
  it through the internal probe `authz.isAnonymousAccount`).
- **Authorization is always server-derived.** No public function accepts a `userId`,
  `ownerId` or workspace owner in its arguments; every resource is re-checked against
  the session (`agents`, `executions`, `deployments`, `schedules`, `knowledge`, `settings`,
  `secrets`). A foreign id answers exactly like a missing one (`NOT_FOUND` / `null`).
  The public deployment API authenticates with a deployment-scoped bearer key and
  resolves its owner from that key row — never from the request body.
- **Demo workspace (replaces guest access):** `Try AgentAIer Demo` performs a REAL
  sign-in and then provisions an owner-scoped demo workspace
  (`src/convex/demoWorkspace.ts`): isolated data (the owner's own `userId` scope),
  **Demo execution mode** by default, stricter quota (20 runs/hour vs the standard
  account cap), **no administrative privileges**, and the deployment's **platform LLM
  credential is withheld** from demo runs (an operator can opt in explicitly with
  `AGENTAIER_DEMO_PLATFORM_KEY=1`).
- **Demo Mode is an EXECUTION mode, never an authentication mode.** "Demo" describes
  how a run behaves (deterministic demo output, no live provider call), while the
  session still belongs to a real authenticated account. Execution mode is pinned to
  the execution, so changing Settings mid-run can never turn a Demo run into a Live
  run or vice versa.
- **Operational note:** `src/convex/auth.ts` and `src/convex/auth.config.ts` are
  template-managed. The V1.0 hardening intentionally removes the guest provider from
  `auth.ts` (the only change there) to close the anonymous authentication path; no
  other auth wiring was altered.

# Using Authentication (Important!)

You must follow these conventions when using authentication.

## Auth is already set up.

All convex authentication functions are already set up. The auth uses email OTP; the anonymous/guest provider was removed for V1.0 (see "Authentication model & trust boundary" above).

The email OTP configuration is defined in `src/convex/auth/emailOtp.ts`. DO NOT MODIFY THIS FILE.

Also, DO NOT MODIFY THESE AUTH FILES: `src/convex/auth.config.ts` and `src/convex/auth.ts`.

## Using Convex Auth on the backend

On the `src/convex/users.ts` file, you can use the `getCurrentUser` function to get the current user's data.

## Using Convex Auth on the frontend

The `/auth` page is already set up to use auth. Navigate to `/auth` for all log in / sign up sequences.

You MUST use this hook to get user data. Never do this yourself without the hook:
```typescript
import { useAuth } from "@/hooks/use-auth";

const { isLoading, isAuthenticated, user, signIn, signOut } = useAuth();
```

## Protected Routes

The starter `/dashboard` route is protected with `RequireAuth`, which sends
signed-out users to `/auth?returnTo=<current route>`. Extend that page for the
product's authenticated experience, and reuse `RequireAuth` when adding another
protected route.

## Auth Page

The auth page is defined in `src/pages/Auth.tsx`. Send sign-in and sign-up actions
to `/auth`.

## Authorization

You can perform authorization checks on the frontend and backend.

On the frontend, you can use the `useAuth` hook to get the current user's data and authentication state.

You should also be protecting queries, mutations, and actions at the base level, checking for authorization securely.

## Adding a redirect after auth

The `/auth` route in `src/main.tsx` redirects to `/dashboard` by default. If the
product's main authenticated route is different, update `redirectAfterAuth` to
that route. A validated same-origin `returnTo` query parameter takes priority so
users can resume the protected page they originally requested. Never leave an
authenticated product redirecting back to the public landing page.

## Complete authenticated products

When the requested product implies accounts, a workspace, a dashboard, or other
signed-in functionality, the task is not complete with only a landing page and
auth form. Build the main authenticated experience, protect its route, and verify
that signing in reaches it.

# Frontend Conventions

You will be using the Vite frontend with React 19, Tailwind v4, and Shadcn UI.

Generally, pages should be in the `src/pages` folder, and components should be in the `src/components` folder.

Shadcn primitives are located in the `src/components/ui` folder and should be used by default.

## Page routing

Your page component should go under the `src/pages` folder.

When adding a page, update the react router configuration in `src/main.tsx` to include the new route you just added.

## Shad CN conventions

Follow these conventions when using Shad CN components, which you should use by default.
- Remember to use "cursor-pointer" to make the element clickable
- For title text, use the "tracking-tight font-bold" class to make the text more readable
- Always make apps MOBILE RESPONSIVE. This is important
- AVOID NESTED CARDS. Try and not to nest cards, borders, components, etc. Nested cards add clutter and make the app look messy.
- AVOID SHADOWS. Avoid adding any shadows to components. stick with a thin border without the shadow.
- Avoid skeletons; instead, use the loader2 component to show a spinning loading state when loading data.


## Landing Pages

You must always create good-looking designer-level styles to your application. 
- Make it well animated and fit a certain "theme", ie neo brutalist, retro, neumorphism, glass morphism, etc

Use known images and emojis from online.

If the user is logged in already, show the get started button to say "Dashboard" or "Profile" instead to take them there.

## Responsiveness and formatting

Make sure pages are wrapped in a container to prevent the width stretching out on wide screens. Always make sure they are centered aligned and not off-center.

Always make sure that your designs are mobile responsive. Verify the formatting to ensure it has correct max and min widths as well as mobile responsiveness.

- Always create sidebars for protected dashboard pages and navigate between pages
- Always create navbars for landing pages
- On these bars, the created logo should be clickable and redirect to the index page

## Animating with Framer Motion

You must add animations to components using Framer Motion. It is already installed and configured in the project.

To use it, import the `motion` component from `framer-motion` and use it to wrap the component you want to animate.


### Other Items to animate
- Fade in and Fade Out
- Slide in and Slide Out animations
- Rendering animations
- Button clicks and UI elements

Animate for all components, including on landing page and app pages.

## Three JS Graphics

Your app comes with three js by default. You can use it to create 3D graphics for landing pages, games, etc.


## Colors

You can override colors in: `src/index.css`

This uses the oklch color format for tailwind v4.

Always use these color variable names.

Make sure all ui components are set up to be mobile responsive and compatible with both light and dark mode.

Set theme using `dark` or `light` variables at the parent className.

## Styling and Theming

When changing the theme, always change the underlying theme of the shad cn components app-wide under `src/components/ui` and the colors in the index.css file.

Avoid hardcoding in colors unless necessary for a use case, and properly implement themes through the underlying shad cn ui components.

When styling, ensure buttons and clickable items have pointer-click on them (don't by default).

Always follow a set theme style and ensure it is tuned to the user's liking.

## Toasts

You should always use toasts to display results to the user, such as confirmations, results, errors, etc.

Use the shad cn Sonner component as the toaster. For example:

```
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
export function SonnerDemo() {
  return (
    <Button
      variant="outline"
      onClick={() =>
        toast("Event has been created", {
          description: "Sunday, December 03, 2023 at 9:00 AM",
          action: {
            label: "Undo",
            onClick: () => console.log("Undo"),
          },
        })
      }
    >
      Show Toast
    </Button>
  )
}
```

Remember to import { toast } from "sonner". Usage: `toast("Event has been created.")`

## Dialogs

Always ensure your larger dialogs have a scroll in its content to ensure that its content fits the screen size. Make sure that the content is not cut off from the screen.

Ideally, instead of using a new page, use a Dialog instead. 

# Using the Convex backend

You will be implementing the convex backend. Follow your knowledge of convex and the documentation to implement the backend.

## The Convex Schema

You must correctly follow the convex schema implementation.

The schema is defined in `src/convex/schema.ts`.

Do not include the `_id` and `_creationTime` fields in your queries (it is included by default for each table).
Do not index `_creationTime` as it is indexed for you. Never have duplicate indexes.


## Convex Actions: Using CRUD operations

When running anything that involves external connections, you must use a convex action with "use node" at the top of the file.

You cannot have queries or mutations in the same file as a "use node" action file. Thus, you must use pre-built queries and mutations in other files.

You can also use the pre-installed internal crud functions for the database:

```ts
// in convex/users.ts
import { crud } from "convex-helpers/server/crud";
import schema from "./schema.ts";

export const { create, read, update, destroy } = crud(schema, "users");

// in some file, in an action:
const user = await ctx.runQuery(internal.users.read, { id: userId });

await ctx.runMutation(internal.users.update, {
  id: userId,
  patch: {
    status: "inactive",
  },
});
```


## Common Convex Mistakes To Avoid

When using convex, make sure:
- Document IDs are referenced as `_id` field, not `id`.
- Document ID types are referenced as `Id<"TableName">`, not `string`.
- Document object types are referenced as `Doc<"TableName">`.
- Keep schemaValidation to false in the schema file.
- You must correctly type your code so that it passes the type checker.
- You must handle null / undefined cases of your convex queries for both frontend and backend, or else it will throw an error that your data could be null or undefined.
- Always use the `@/folder` path, with `@/convex/folder/file.ts` syntax for importing convex files.
- This includes importing generated files like `@/convex/_generated/server`, `@/convex/_generated/api`
- Remember to import functions like useQuery, useMutation, useAction, etc. from `convex/react`
- NEVER have return type validators.
