# 09 — LLM Provider Layer

Source: `src/convex/llm.ts` (a `"use node"` module — the transport seam),
`src/convex/llmConfig.ts` (configuration + credential policy),
`src/convex/llmtypes.ts` (types), `src/lib/agent/normalizeApiKey.ts`.

## 1. Provider abstraction

- One OpenAI-compatible transport. `chatCompletion(config, messages, options)`
  performs a single POST to `{baseUrl}/chat/completions` and returns assistant
  content and/or native `tool_calls`.
- Provider identity (`config.provider`) drives only the optional
  `strict` flag on tool definitions (`applyStrictToolCalling`, openai-only). The
  request/response shape is OpenAI-compatible by construction.
- `DEFAULT_BASE_URL = "https://api.openai.com/v1"`, `DEFAULT_MODEL = "gpt-4o"`,
  `DEFAULT_TIMEOUT_MS = 60000`.

| Behavior | Code implemented | Automated tested | Live verified |
|---|---|---|---|
| OpenAI-compatible chat completion | yes | yes (scripted local provider) | **no** |
| Native `tool_calls` parsing | yes | yes (`agentLoop.e2e`, probe) | no |
| API-key normalization | yes | yes (`apiKeyHandling.e2e`) | no |
| Base-URL SSRF check | yes | yes (`ssrf.e2e`) | no |
| Connection test | yes | yes (`apiKeyHandling.e2e`) | no |
| Platform credential isolation | yes | yes (`apiKeyHandling.e2e`) | no |
| Real OpenAI `gpt-4o` completion | yes (code path) | no | **no** (no credential) |

## 2. Configuration and credential sources

`llmConfig.ts`:

- `LLMConfig.credentialSource` ∈ `user | platform | none`, plus
  `platformCredentialBlocked` and a `reason`.
- `TRUSTED_PLATFORM_ENDPOINTS = ["api.openai.com", "platform.openai.com"]`.
- `checkLlmBaseUrl()` validates a custom base URL.
- `credentialStatus()` reports what will be used.
- `resolveConfig()` decides the credential:
  - a **user** key when the user has configured one;
  - the **platform** key only when `userBaseUrl === ""` and an env base URL is
    present, **or** the endpoint is a trusted platform endpoint;
  - a platform credential is **blocked** for a user-controlled endpoint
    (reason `custom-endpoint`);
  - a **demo** account never spends the platform credential (the `demoAccount`
    flag travels with owner resolution in `resolveOwnerConfig`).
- `isLive(config)` / `assertLiveReady(config)` — Live Mode without a usable key is
  an explicit error (`LLM_CREDENTIAL_BLOCKED` vs `LLM_NOT_CONFIGURED`), never a
  silent Demo fallback.
- `describeModel()` produces display metadata.

## 3. API key handling

- `normalizeApiKey.ts`: strips whitespace and invisible characters, requires
  printable ASCII, and throws `LLM_KEY_INVALID_FORMAT` otherwise. The error never
  carries the key or the offending character. `isHeaderValidationError` detects a
  raw HTTP-client header failure and remaps it to the same safe code.
- Keys are stored encrypted (doc 10) and decrypted only inside the Node action for
  the duration of one call.

## 4. Request path (SSRF + redirects)

- The base URL is validated with `validateTarget` from `urlSafety.ts` with
  `maxRedirects: 0`: the LLM endpoint may not redirect.
- The POST goes through `guardedHttpRequest` with `allowWriteMethods: true` (the
  LLM call is a POST by design) and an address policy where private addresses are
  allowed only when `AGENT_LLM_ALLOW_PRIVATE` or `AGENT_HTTP_ALLOW_PRIVATE` is set
  (this is what lets tests point at a local scripted provider).
- The credential is only ever sent to the validated, pinned address.

## 5. Response and error mapping

- `401`/`403` → `LLM_AUTH`; `429` → `LLM_RATE_LIMIT`; `400`/`422` →
  `LLM_BAD_REQUEST`; other non-OK → `LLM_SERVER_ERROR`.
- Empty content with no tool calls → `LLM_BAD_RESPONSE`.
- A timeout surfaces as `LLM_TIMEOUT`; a transport failure as `LLM_NETWORK`.
- `parseJSONResponse` parses structured Architect output.

## 6. Connection testing

- `testConnection` / `testConnectionForOwner` (internalAction) resolve the owner's
  settings + vault and probe the provider, returning a structured result (used by
  the Settings page's `testConnectionAction`).

## 7. Credential isolation

- A platform credential cannot be spent on a user-controlled endpoint
  (`platformCredentialBlocked`).
- Demo workspaces withhold the platform credential by default
  (`AGENTAIER_DEMO_PLATFORM_KEY` opt-in).
- The client never receives a key value; `settings.get` exposes booleans only.

## 8. Status

- Code paths and the surrounding security controls are IMPLEMENTED + TESTED against
  a scripted local provider.
- **Real provider completion is NOT VERIFIED — REQUIRES MANUAL CONFIRMATION.** No
  `LLM_API_KEY` exists on the deployment and none is available in this
  environment; the opt-in smoke test (`zz_audit_probe.test.ts`, gated on
  `AGENTAIER_REAL_PROVIDER_SMOKE=1` + `LLM_API_KEY`) is skipped. Do not claim a
  live provider test.
