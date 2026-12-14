# 10 — Security and Trust Boundary

Every control below is described from source. No compliance certification exists
anywhere in the repository (no SOC 2 / ISO 27001 / GDPR / HIPAA / PCI evidence);
do not claim one.

Legend: `IMPLEMENTED` · `TESTED` · `LIVE VERIFIED` · `NOT VERIFIED` ·
`KNOWN LIMITATION`.

## 1. Outbound request guard (`src/lib/agent/urlSafety.ts`)

All tool HTTP, LLM base URLs, and approval notifications pass the single guard
`guardedHttpRequest()`.

| Control | Implementation | Status |
|---|---|---|
| Scheme restriction | only `http`/`https` accepted | IMPLEMENTED + TESTED |
| Embedded-credential refusal | a URL containing userinfo is rejected | IMPLEMENTED + TESTED |
| Domain allowlist | `hostMatchesEntry` / `hostAllowed` / `destinationExplicitlyAllowlisted` | IMPLEMENTED + TESTED |
| DNS resolution with **every** answer classified | `validateTarget` classifies all addresses and pins | IMPLEMENTED + TESTED |
| Private / loopback / link-local / CGNAT / reserved blocking | `classifyAddress` | IMPLEMENTED + TESTED |
| Metadata endpoints | `169.254.169.254`, `169.254.170.2`, `100.100.100.200`, IPv6 `fd00:ec2::254` | IMPLEMENTED + TESTED |
| IPv6 ULA / link-local | classified in `parseIpv6`/`classifyAddress` | IMPLEMENTED + TESTED |
| Mixed / ambiguous representations | `parseIpv4`/`parseIpv6` normalize before classification | IMPLEMENTED + TESTED |
| DNS pinning (connect to the validated address) | pinned connection | IMPLEMENTED + TESTED |
| DNS rebinding | post-connect check → `SSRF_REBINDING_DETECTED` | IMPLEMENTED + TESTED |
| Redirect re-validation | each hop re-validated, capped | IMPLEMENTED + TESTED |
| Request timeout | per-call timeout; the guard destroys the socket | IMPLEMENTED + TESTED |
| Response size cap | enforced in `guardedHttpRequest` | IMPLEMENTED + TESTED |
| Write-method refusal | non-idempotent methods refused unless allowlisted/approved → `URL_WRITE_NOT_ALLOWED` | IMPLEMENTED + TESTED |
| Policy from env | `AGENT_HTTP_ALLOW_PRIVATE`, `AGENT_HTTP_ALLOW_WRITE_METHODS`, `AGENT_HTTP_ALLOWLIST`, `AGENT_HTTP_MAX_REDIRECTS` | IMPLEMENTED |

`UrlGuardError` carries a `URL_GUARD_CODES` code, so a blocked call appears in the
trace with the exact rule that refused it.

## 2. LLM endpoint safety

- Base URL validated with `maxRedirects: 0` (the provider may not redirect).
- Private addresses allowed only via `AGENT_LLM_ALLOW_PRIVATE` /
  `AGENT_HTTP_ALLOW_PRIVATE` (used by tests for a local provider).
- A platform credential is never sent to a user-controlled endpoint
  (`platformCredentialBlocked`, reason `custom-endpoint`).
- Status: IMPLEMENTED + TESTED; real provider NOT VERIFIED.

## 3. Secret encryption at rest (`src/convex/secretVault.ts`)

| Control | Implementation | Status |
|---|---|---|
| Cipher | AES-256-GCM, stored as `v1.iv.tag.ct` | IMPLEMENTED + TESTED |
| Key derivation | HKDF-SHA256, purpose-bound keys (`secret-encryption`, `outbound-signing`) | IMPLEMENTED + TESTED |
| Key source | `AGENTAIER_ENCRYPTION_KEY` (`SECRET_KEY_ENV_VAR`), min length 16 | IMPLEMENTED |
| Fail closed | absent → `SECRET_KEY_NOT_CONFIGURED`; weak → `SECRET_KEY_WEAK` | IMPLEMENTED + TESTED |
| Refuse plaintext | `decryptSecret` refuses a non-ciphertext value → `SECRET_NOT_ENCRYPTED` | IMPLEMENTED + TESTED |
| Outbound signing | `signPayload` → `sha256=<hex>` | IMPLEMENTED + TESTED |
| Owner config resolution | `resolveOwnerConfig(raw, vault, { demoAccount })` | IMPLEMENTED + TESTED |

The deployment env list (names only) includes `AGENTAIER_ENCRYPTION_KEY` —
`[REDACTED — SECRET EXISTS]`. Because it is present, existing ciphertext rows are
readable by the current deployment.

## 4. Secret isolation

- `secretStore` never returns a value from a client query; the public
  `settings.get` exposes only `hasApiKey`, `hasApprovalWebhook`,
  `secretStorageConfigured` (booleans).
- Names are constants (`secretNames.ts`): `llm.apiKey`, `notifications.approvalWebhook`.
- Status: IMPLEMENTED + TESTED.

## 5. Credential exposure prevention

- The client never receives an API key value.
- Deployment API keys are stored only as SHA-256 hashes + `prefix`/`last4`; the raw
  key is returned once at creation.
- Error messages are sanitized: `LLM_KEY_INVALID_FORMAT` never carries the key or
  the offending character; `AUTH_EMAIL_*` errors carry no provider detail.
- Status: IMPLEMENTED + TESTED.

## 6. Approval security

- A gate belongs to exactly one execution, must be `pending`, must not be expired.
- Resume is compare-and-set (`claimResume`) so it happens exactly once; the mode is
  immutable across the pause; the tool is re-authorized against the **pinned**
  version.
- Approval notifications carry `x-agentai-er-signature` (HMAC via
  `signPayload`), an event id, and an idempotency key
  (`approval:<executionId>:<approvalId>`).
- Status: IMPLEMENTED + TESTED.

## 7. Notification security

- `runtimeNotify.resolveNotificationTarget` uses the owner vault, falling back to
  `AGENTAIER_APPROVAL_WEBHOOK_URL`.
- Delivery never throws; each attempt is recorded in `approvalNotifications`
  (audit rows store `targetHost` only — never the full URL or secret).
- Status: IMPLEMENTED + TESTED (against a local receiver).

## 8. Export / import protection

- `portable.ts` scans a package for embedded secrets when building/serializing so an
  export does not leak credentials.
- `.agentai` package format `agentai`, version `1.0`.
- Status: IMPLEMENTED + TESTED (`deployment.e2e.test.ts`).

## 9. Cross-user isolation

- Ownership helpers (`authz.ts`) answer `NOT_FOUND` for a foreign id, with the same
  message as a genuinely missing id, so ids cannot be probed.
- `agents.get` returns `null` for a foreign id.
- Every write re-checks ownership against the server-derived identity.
- Status: IMPLEMENTED + TESTED (`authz.test.ts`, `p0SecurityRegression.e2e.test.ts`).

## 10. Trust boundary summary

```mermaid
flowchart LR
  subgraph Untrusted
    B[Browser]
    K[API key holder]
  end
  subgraph Trusted[Convex trusted boundary]
    AUTH[auth context / API-key hash]
    AZ[authz ownership]
    RT[runtime]
    G[guardedHttpRequest]
  end
  EXT[External hosts]
  B -->|session| AUTH --> AZ --> RT
  K -->|bearer agai_| AUTH
  RT --> G --> EXT
```

- The browser and API-key holders are untrusted.
- The Convex deployment is the trusted boundary.
- All outbound egress leaves through the single guard.

## 11. Certifications

None. No certification artifact of any kind is present in the repository. This is a
KNOWN LIMITATION for any procurement/compliance process; it is not evidence of a
security failure, only of an unasserted claim.
