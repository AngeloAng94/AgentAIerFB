# 05 — Data Model and Persistence

Source of truth: `src/convex/schema.ts` (605 lines). The schema ends with
`{ schemaValidation: false }`, so Convex does **not** enforce table field types at
write time — see TD-06 in doc 16.

Status labels follow `01_EXECUTIVE_TECHNICAL_AUDIT.md`.

## 1. Identity and account

| Table | Purpose | Identifiers | Ownership | Key fields | Notes |
|---|---|---|---|---|---|
| `authTables.*` | `@convex-dev/auth` tables | auth ids | per-user | sessions, accounts, verification codes | managed by the auth library |
| `users` | application user document | `_id` | self | `isAnonymous` | `users.currentUser` reads only the current user |

`isAnonymous` exists because an Anonymous provider once existed; it was removed
(`auth.ts` now exposes only `emailOtp`). `authz.assertAccountIdentity` rejects
`isAnonymous` accounts for account-level operations. Anonymous/guest sign-in is
**NOT IMPLEMENTED** as a product path.

## 2. Agents and versions

| Table | Purpose | Identifiers | Ownership | Key fields | Versioning |
|---|---|---|---|---|---|
| `agents` | the agent document + current specification | `_id` | `userId` (server-derived) | `name`, `specification` (`v.any()`), `toolIds`, `knowledge`, `workflow`, `permissions`, `version`, `status`, timestamps | `version` bumps on snapshot-creating mutations |
| `agentVersions` | immutable specification snapshots | `_id`, index `by_agent` | via `agentId` | `agentId`, `version`, `specification` (`v.any()`), `note`, `createdAt` | append-only; historical executions keep their recorded version |
| `evaluations` | deterministic evaluation cases + last result | `_id` | via `agentId` | `lastResult` | word/phrase matching, not an LLM judge |

**Mutation paths (see doc 06 for the full analysis):**
`agents.create` inserts the agent and a v1 snapshot; `agents.updateWithVersion`
patches the agent and inserts a new snapshot; `agents.update` patches
`name`/`instructions`/`status` **without** a snapshot or version bump;
`agents.restoreVersion` inserts a new snapshot containing an old specification;
`agents.remove` deletes the agent and its versions.

**Read paths:** `agents.list` (`by_user`), `agents.get` (returns `null` for a
foreign id), `agents.listVersions` (`by_agent`).

## 3. Executions and steps

| Table | Purpose | Identifiers | Key fields | Immutability |
|---|---|---|---|---|
| `executions` | one run + its result | `_id`; indexes `by_agent`, `by_user`, `by_status`, `by_user_status`, `by_deployment` | `agentVersionId`, `deploymentId`, `origin`, `metadata`, `mode`, `status`, `pendingApprovalId`, `pendingState` (`v.any()`), `lastHeartbeatAt`, `toolIdsUsed` | status transitions mutate; the recorded version is not rewritten |
| `executionSteps` | ordered trace of a run | `_id` | `toolCall` (object), `order`, `type`, `status`, `requiresApproval`, `approved` | append-mostly; `patchStep` updates a step's outcome |

`executionStatusValidator` = `queued | running | waiting_approval | completed |
failed | cancelled`.

## 4. Tools

| Table | Purpose | Key fields | Notes |
|---|---|---|---|
| `tools` | registry of tool definitions (built-in + custom) | `name`, `description`, `category`, `inputSchema`, `outputSchema`, `permissions`, `riskLevel`, `requiresApproval`, `executor`, `executable`, `enabled`, `isBuiltin`, `mockResponse` | index `by_builtin`; reconciliation owns all canonical fields **except** `enabled` |

Built-in identity is the tool `name`. Reconciliation never deletes, never
creates duplicates, and never touches custom (non-builtin) rows. See doc 07.

## 5. Deployments and API keys

| Table | Purpose | Key fields |
|---|---|---|
| `deployments` | a pinned, externally callable agent endpoint | `agentVersionId`/`agentVersion`, `mode`, `endpointPath`/`webhookPath`, `requiredTools`, `knowledgeDocumentIds` (pin), `configuration`, `status` |
| `apiKeys` | deployment API credentials | `keyHash` (**only**), `prefix`, `last4`, `scope`, `rotatedFrom`, revocation state |

`deploymentStatusValidator` covers the environment/status set
(`production | staging | development`). API keys are stored as SHA-256 hashes;
the raw key is returned exactly once at creation (`apiKeys.create` action).

## 6. Knowledge

| Table | Purpose | Key fields |
|---|---|---|
| `knowledgeDocuments` | an uploaded corpus document | `agentId`, `name`, `status` (`ready|processing|failed`), `chunkCount`, timestamps |
| `knowledgeChunks` | an indexed chunk + its vector | `documentId`, `agentId`, `index`, `text`, `vector` |

Retrieval is lexical (hashed term-frequency vectors, dim 256) — see doc 08.

## 7. Approvals and notifications

| Table | Purpose | Key fields |
|---|---|---|
| `approvals` | a human decision gate | `executionId`, `toolName`, `status` (`pending|approved|rejected|expired`), `expiresAt`, `notifiedAt` |
| `approvalNotifications` | delivery audit for a gate | `targetHost` (**only** — never the full URL/secret), `idempotencyKey`, `status`, `attempts`, `httpStatus`, `detail` |

## 8. Schedules

| Table | Purpose | Key fields |
|---|---|---|
| `schedules` | a recurrence pinned to an agent version | `agentVersion`, cadence, input, mode, `nextRunAt`, `enabled`; index `by_due` |

`schedules.tick` claims due rows atomically (advancing `nextRunAt`) before
dispatching `internal.runtime.runForSchedule`. `scheduleCadenceValidator`,
`describeCadence`, and `nextRunAt` define the supported shapes (`every N minutes`,
hourly, daily `HH:MM`, `M H * * *`).

## 9. Rate limits and demo

| Table | Purpose | Key fields |
|---|---|---|
| `rateLimitCounters` | atomic fixed-window counters | key + window; index `by_key_window` |
| `demoWorkspaces` | the per-user demo workspace state | activation/current state |

## 10. Secrets and settings

| Table | Purpose | Key fields | Notes |
|---|---|---|---|
| `secrets` | encrypted credentials at rest | `valueCipher` | AES-256-GCM `v1.iv.tag.ct` |
| `settings` | per-user non-secret settings | notification target, connection-test metadata | **no credential field** |

`secretStore` never returns a value from a client query; the public `settings.get`
exposes only booleans (`hasApiKey`, `hasApprovalWebhook`,
`secretStorageConfigured`).

## 11. Immutability summary

| Immutable once written | Mutable |
|---|---|
| `agentVersions` rows (specification snapshots) | `agents` (current spec + `version` bumps) |
| `executions.agentVersionId` / recorded version | `executions.status` transitions |
| `executionSteps` content (a step may be patched once to record outcome) | `executions.pendingState`, `lastHeartbeatAt` |
| `approvalNotifications` idempotency rows | approval `status`, `notifiedAt` |
| `apiKeys.keyHash` (the raw key is never stored) | `apiKeys` revocation |
| `knowledgeChunks` (regenerated only by re-upload) | `knowledgeDocuments.status` |

## 12. Retention / lifecycle

- **No retention policy is implemented** — there is no TTL purge, archival, or
  deletion job for executions, steps, notifications, or knowledge chunks.
- Lifecycle closures that *do* exist: `approvals.expireDue` (gates →
  `expired`), `schedules.tick` (advance `nextRunAt`), and
  `executions.recoverStale` (stuck `running` → `EXECUTION_TIMEOUT`).
- `agents.remove` deletes the agent and its version rows; it does not cascade to
  executions.
