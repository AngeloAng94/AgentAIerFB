# 13 — Deployment and API

## 1. Deployment model

Source: `src/convex/deployments.ts`, `deploymentContext.ts`, `deploymentView.ts`,
`agentPackages.ts`, `src/lib/agent/portable.ts`.

- A **deployment** pins an agent version and exposes it for external invocation.
- `deployments.deploy` **validates the pinned version through
  `compileSpecification` first** — an unrunnable version cannot be deployed — then
  pins the `agentVersion` and the READY knowledge document ids
  (`knowledgeDocumentIds`).
- Lifecycle: `redeploy`, `disable`, `remove`, `list`, `listByAgent`, `get`,
  `documentation`, `preflight`, `recordRunFailure`.
- Environments: `production | staging | development`.
- `deploymentContext` resolves the registry (`loadRegistryFor`), the LLM config
  (`loadLlmConfigFor`), and tool ids (`registryToolIds`) for a deployment run.

## 2. Public HTTP API

Source: `src/convex/http.ts`, `publicApi.ts`.

| Method | Route | Auth | Purpose |
|---|---|---|---|
| POST | `/v1/deployments/{id}/run` | bearer API key | run a deployment |
| POST | `/v1/webhooks/{id}` | bearer API key | webhook-style run |
| GET | `/v1/executions/{id}` | bearer API key | read one execution |
| GET | `/v1/executions?executionId=` | bearer API key | read an execution by query |
| GET | `/v1/health` | **none** | health probe |

- `auth.addHttpRoutes(http)` also mounts the Convex Auth routes.
- `readJson` enforces a **256 KB** body cap.
- `requireApiKey` extracts the bearer token.
- Errors are coded: `KNOWN_CODES` mapped to HTTP status via `STATUS_BY_CODE`.

### Authorization flow (`publicApi`)

1. `authorize` — hash lookup of the bearer key, revoked check, scope check
   (`deployment:run`), deployment-owner check.
2. `normalizeInput` — normalizes the request payload.
3. Per-owner rate limits (`MAX_API_RUNS_PER_OWNER_PER_MINUTE = 60`,
   `MAX_RUNS_PER_OWNER_PER_HOUR = 600`).
4. `dispatch` → `internal.runtime.runForDeployment` with the pinned
   `knowledgeDocumentIds`.
5. `executionStatus` enforces deployment scope on reads.

Status: IMPLEMENTED + TESTED through the **real** `http.ts` router via `t.fetch`
(`deployment.e2e.test.ts`, `p0SecurityRegression.e2e.test.ts`).

## 3. API keys

- Raw key prefix `agai`, scope `deployment:run`.
- Stored as a SHA-256 hash + `prefix`/`last4`/`rotatedFrom`; the raw value is
  returned **once** at creation.
- `apiKeys.ts`: `create` (action), `revoke`, `rotate`, internal `insert`/
  `rotateIn`/`findByHash`/`touch`.
- Constant-time comparison (`src/lib/agent/apiKey.ts`).

## 4. Export / import (.agentai)

Source: `portable.ts`, `agentPackages.ts`.

| Property | Value |
|---|---|
| Package format | `agentai` |
| Format version | `1.0` |
| File extension | `.agentai` |
| Runtime version | `1.2.0` |
| Operations | `build`, `serialize`, `parse`, `validate` (+ secret scanning) |
| Convex path | `agentPackages.build` / `dryRun` / `importAgent` |

Status: IMPLEMENTED + TESTED (`deployment.e2e.test.ts`). The secret scanner means
an exported package does not carry embedded credentials.

## 5. Runtime targets

`portable.ts` declares `RUNTIME_CAPABILITIES` and `RUNTIME_TARGETS`. These **agree
with the code**: the cloud runtime is implemented; the following are marked
ROADMAP with no implementation behind them:

| Target | Status |
|---|---|
| Cloud (this Convex deployment) | IMPLEMENTED |
| `docker-runtime` | ROADMAP |
| `local-runtime` | ROADMAP |
| `third-party-cloud-hosting` | ROADMAP |

## 6. Environment variables and required secrets

Names only; values are never printed.

| Env var | Purpose | Required | Presence verified |
|---|---|---|---|
| `AGENTAIER_ENCRYPTION_KEY` | vault master key (HKDF root) | yes for secrets at rest | present |
| `JWKS` | Convex Auth JWT verification | for auth | present |
| `JWT_PRIVATE_KEY` | Convex Auth signing | for auth | present |
| `SITE_URL` | app site URL | yes | present |
| `VLY_APP_NAME` | deployment app name | optional | present |
| `VLY_CONVEX_AUTH_ISSUER` | federated issuer | yes for federated login | present |
| `VLY_EMAIL_API_KEY` | OTP email sender key | yes for OTP delivery | present |
| `VLY_INTEGRATION_BASE_URL` | Vly integration base | optional | present |
| `VLY_INTEGRATION_KEY` | Vly integration key | optional | present |
| `LLM_API_KEY` | provider key (platform) | for Live Mode | **absent** |

Additional optional policy env vars read by the code (not present in the observed
list): `AGENT_HTTP_*`, `AGENT_LLM_ALLOW_PRIVATE`, `AGENTAIER_APPROVAL_TTL_MS`,
`AGENTAIER_APPROVAL_WEBHOOK_URL`, `AGENTAIER_MIN_SCHEDULE_MINUTES`,
`AGENTAIER_SCHEDULER_REQUIRE_APPROVAL`, `AGENTAIER_ALLOW_SCHEDULE_RECURSION`,
`AGENTAIER_DEMO_PLATFORM_KEY`, `AGENTAIER_REAL_PROVIDER_SMOKE`.

`settings.save` (action) encrypts provider keys before write and migrates legacy
plaintext. The public `settings.get` exposes only booleans; keys are entered via
the product's Settings UI (this audit does not edit env files).

## 7. Deployment status summary

| Capability | Status |
|---|---|
| Cloud deployment + public API | IMPLEMENTED + TESTED |
| Webhook invocation | IMPLEMENTED + TESTED |
| API-key lifecycle (create/rotate/revoke) | IMPLEMENTED + TESTED |
| Per-owner quota on the API | IMPLEMENTED + TESTED |
| `.agentai` export/import | IMPLEMENTED + TESTED |
| Agent guide / documentation generation | IMPLEMENTED + TESTED |
| Docker / local runtime | ROADMAP (declared, not implemented) |
| Third-party cloud hosting | ROADMAP (declared, not implemented) |
