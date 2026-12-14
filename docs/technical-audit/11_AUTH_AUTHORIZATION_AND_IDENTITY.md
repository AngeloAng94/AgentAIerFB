# 11 — Authentication, Authorization, and Identity

## 1. Identity model

Identity always comes from one of exactly two server-verified sources:

1. a **Convex Auth session** (`ctx.auth.getUserIdentity()`), or
2. a **verified deployment API key** (bearer `agai_…`, hash lookup in `publicApi`).

There is no third source. No query, mutation, or action accepts an owner/user id
from the client.

## 2. Authentication methods (`src/convex/auth.ts`, `auth.config.ts`)

| Method | Implementation | Status |
|---|---|---|
| Email OTP (passwordless) | `email-otp` provider; 6-digit code; `maxAge` 15 min | code IMPLEMENTED; real delivery NOT VERIFIED |
| Federated OIDC / custom JWT | self-issued OIDC (`domain = CONVEX_SITE_URL`, `appID = "convex"`) + `customJwt` provider | code IMPLEMENTED; NOT VERIFIED here |
| Anonymous/guest | **removed** — `auth.ts` exposes only `emailOtp` | NOT IMPLEMENTED as a product path |

### emailOtp (`src/convex/auth/emailOtp.ts`)

- Sends via `https://auth.freebuff.app/send_otp` with an `x-api-key` header read
  from `VLY_EMAIL_API_KEY`.
- Sanitized failures: `AUTH_EMAIL_NOT_CONFIGURED`, `AUTH_EMAIL_SEND_FAILED`.
- The key is `[REDACTED — SECRET EXISTS]` (present in the deployment env list).

### Federated provider (`auth.config.ts`)

- The `customJwt` provider verifies tokens from the Freebuff issuer
  (`VLY_CONVEX_AUTH_ISSUER ?? https://freebuff.com`), JWKS at
  `/api/web/.well-known/jwks.json`, algorithm RS256, `applicationID = "vly-convex"`.
- A source comment explicitly warns **not** to convert the first (self-issued OIDC)
  entry into `customJwt`.

## 3. Authorization primitives (`src/convex/authz.ts`)

- `requireUserId(ctx)` — returns the authenticated id or throws
  `AuthzError` `AUTH_REQUIRED`.
- `assertAccountIdentity(ctx)` — rejects `isAnonymous` accounts for account-level
  operations.
- `isOwned(stored, userId)` — string comparison of the stored owner id.
- `ownsAgent(ctx, id)` — non-throwing ownership probe.
- `requireOwnedAgent` / `requireOwnedExecution` / `requireOwnedDocument` /
  `requireOwnedEvaluation` / `requireOwnedApproval` / `requireOwnedStep` — throw
  `NOT_FOUND` for a foreign or missing resource.
- `AuthzError` codes: `AUTH_REQUIRED`, `NOT_FOUND`.

Status: IMPLEMENTED + TESTED (`authz.test.ts`).

## 4. Client-supplied identity is ignored

- `agents.create` sets `userId: String(userId)` from the session.
- `architect.*` call `requireUserId(ctx)` before doing anything.
- The runtime's owner comes from the API key/schedule, re-checked per row
  (`runtimePersistence.ownerPersistence`).
- The API-key authorize path resolves the deployment owner from the key record, not
  the request body.

**A forged `userId`/`ownerId` in a payload has no effect.** Status: IMPLEMENTED +
TESTED (`v1Hardening.e2e.test.ts`, `p0SecurityRegression.e2e.test.ts`).

## 5. Cross-user access behavior

- A foreign resource is answered exactly like a missing one: `AuthzError`
  `NOT_FOUND`, identical message, no existence leak (`authz.test.ts` asserts the
  code **and** the message are identical).
- Read endpoints return `null` rather than revealing existence.
- Status: IMPLEMENTED + TESTED.

## 6. Public API authentication (`src/convex/publicApi.ts`, `apiKeys.ts`)

- Bearer API key; the raw key is `agai_…` and is stored only as a SHA-256 hash with
  `prefix`/`last4`/`scope`/`rotatedFrom`.
- `authorize` performs the hash lookup, checks revoked state and scope
  (`deployment:run`), and checks the deployment owner.
- Comparison is constant-time (`src/lib/agent/apiKey.ts`).
- `executionStatus` enforces deployment scope so a key cannot read another
  deployment's execution.
- Status: IMPLEMENTED + TESTED.

## 7. Demo authentication / demo workspaces

- `demoWorkspace` is **not** an auth bypass: a demo owner is still an authenticated
  user. `demoWorkspace.isDemoOwner` only affects credential and quota policy.
- Constants: `DEMO_RUN_LIMIT_PER_HOUR = 20`, `DEMO_SCHEDULE_LIMIT = 3`,
  `DEMO_EXECUTION_MODE = "demo"`.
- The platform credential is withheld for a demo account unless
  `AGENTAIER_DEMO_PLATFORM_KEY=1`; `admin` is always `false`.
- Status: IMPLEMENTED + TESTED (`scenarios.test.ts`).

## 8. Quotas and rate limits

- `rateLimits.consumeInternal` — atomic fixed-window counter; `consumeForUser`;
  `rateLimitMessage` → `RATE_LIMIT_EXCEEDED: …`.
- `schedulerPolicy`: `MAX_API_RUNS_PER_OWNER_PER_MINUTE = 60`,
  `MAX_RUNS_PER_OWNER_PER_HOUR = 600`, `MAX_SCHEDULED_RUNS_PER_USER_PER_HOUR = 120`,
  `MAX_SCHEDULES_PER_USER = 25`, `SCHEDULE_MIN_CADENCE_MINUTES = 15`.
- Status: IMPLEMENTED + TESTED.

## 9. Invariants (verified in source)

- Identity is server-derived; client ids never define authorization.
- Foreign ids produce `NOT_FOUND`, never `FORBIDDEN`.
- Demo Mode is not an authentication bypass.
- Secrets never reach the client.
