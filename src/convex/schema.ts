import { authTables } from "@convex-dev/auth/server";
import { defineSchema, defineTable } from "convex/server";
import { Infer, v } from "convex/values";

export const ROLES = {
  ADMIN: "admin",
  USER: "user",
  MEMBER: "member",
} as const;

export const roleValidator = v.union(
  v.literal(ROLES.ADMIN),
  v.literal(ROLES.USER),
  v.literal(ROLES.MEMBER),
);
export type Role = Infer<typeof roleValidator>;

// ── Agent status lifecycle ──
export const AGENT_STATUS = {
  DRAFT: "draft",
  VALIDATED: "validated",
  TESTING: "testing",
  APPROVED: "approved",
  DEPLOYED: "deployed",
} as const;

export const agentStatusValidator = v.union(
  v.literal(AGENT_STATUS.DRAFT),
  v.literal(AGENT_STATUS.VALIDATED),
  v.literal(AGENT_STATUS.TESTING),
  v.literal(AGENT_STATUS.APPROVED),
  v.literal(AGENT_STATUS.DEPLOYED),
);

// ── Tool risk levels ──
export const RISK_LEVEL = {
  READ: "read",
  LOW: "low",
  MEDIUM: "medium",
  HIGH: "high",
  CRITICAL: "critical",
} as const;

export const riskLevelValidator = v.union(
  v.literal(RISK_LEVEL.READ),
  v.literal(RISK_LEVEL.LOW),
  v.literal(RISK_LEVEL.MEDIUM),
  v.literal(RISK_LEVEL.HIGH),
  v.literal(RISK_LEVEL.CRITICAL),
);

// ── Permission modes ──
export const PERMISSION_MODE = {
  READ_ONLY: "read-only",
  READ_CREATE: "read-create",
  READ_MODIFY: "read-modify",
  FULL_ACCESS: "full-access",
} as const;

export const permissionModeValidator = v.union(
  v.literal(PERMISSION_MODE.READ_ONLY),
  v.literal(PERMISSION_MODE.READ_CREATE),
  v.literal(PERMISSION_MODE.READ_MODIFY),
  v.literal(PERMISSION_MODE.FULL_ACCESS),
);

// ── Execution status (includes queued / cancelled / waiting_approval) ──
export const EXECUTION_STATUS = {
  QUEUED: "queued",
  RUNNING: "running",
  WAITING_APPROVAL: "waiting_approval",
  COMPLETED: "completed",
  FAILED: "failed",
  CANCELLED: "cancelled",
} as const;

export const executionStatusValidator = v.union(
  v.literal(EXECUTION_STATUS.QUEUED),
  v.literal(EXECUTION_STATUS.RUNNING),
  v.literal(EXECUTION_STATUS.WAITING_APPROVAL),
  v.literal(EXECUTION_STATUS.COMPLETED),
  v.literal(EXECUTION_STATUS.FAILED),
  v.literal(EXECUTION_STATUS.CANCELLED),
);

// ── Run mode ──
export const runModeValidator = v.union(v.literal("demo"), v.literal("live"));

// ── Deployment lifecycle ──
export const DEPLOYMENT_STATUS = {
  DEPLOYED: "deployed",
  DISABLED: "disabled",
  FAILED: "failed",
} as const;

export const deploymentStatusValidator = v.union(
  v.literal(DEPLOYMENT_STATUS.DEPLOYED),
  v.literal(DEPLOYMENT_STATUS.DISABLED),
  v.literal(DEPLOYMENT_STATUS.FAILED),
);

/** Where an external execution came from (auditability). */
export const EXECUTION_ORIGIN = {
  TEST_LAB: "test-lab",
  API: "api",
  WEBHOOK: "webhook",
  SCHEDULE: "schedule",
} as const;

export const executionOriginValidator = v.union(
  v.literal(EXECUTION_ORIGIN.TEST_LAB),
  v.literal(EXECUTION_ORIGIN.API),
  v.literal(EXECUTION_ORIGIN.WEBHOOK),
  v.literal(EXECUTION_ORIGIN.SCHEDULE),
);

// ── Schedule cadence ──
// Two shapes only, both fully deterministic: a fixed interval in minutes, or a
// daily UTC time. Real triggers (convex/crons.ts) need a computable next run.
export const scheduleCadenceValidator = v.union(
  v.object({ kind: v.literal("minutes"), every: v.number() }),
  v.object({ kind: v.literal("daily"), hour: v.number(), minute: v.number() }),
);

export type ScheduleCadence = Infer<typeof scheduleCadenceValidator>;

/** Human-readable cadence (UI + observations). */
export function describeCadence(cadence: ScheduleCadence): string {
  if (cadence.kind === "minutes") {
    const every = Math.max(1, Math.round(cadence.every));
    return every === 60 ? "every hour" : `every ${every} minutes`;
  }
  const hh = String(Math.max(0, Math.min(23, Math.round(cadence.hour)))).padStart(2, "0");
  const mm = String(Math.max(0, Math.min(59, Math.round(cadence.minute)))).padStart(2, "0");
  return `every day at ${hh}:${mm} UTC`;
}

/** Next occurrence of a cadence strictly after `from`. */
export function nextRunAt(cadence: ScheduleCadence, from: number): number {
  if (cadence.kind === "minutes") {
    const every = Math.max(1, Math.round(cadence.every));
    return from + every * 60_000;
  }
  const hour = Math.max(0, Math.min(23, Math.round(cadence.hour)));
  const minute = Math.max(0, Math.min(59, Math.round(cadence.minute)));
  const candidate = new Date(from);
  candidate.setUTCSeconds(0, 0);
  candidate.setUTCHours(hour, minute, 0, 0);
  if (candidate.getTime() <= from) candidate.setUTCDate(candidate.getUTCDate() + 1);
  return candidate.getTime();
}

const schema = defineSchema(
  {
    ...authTables,

    users: defineTable({
      name: v.optional(v.string()),
      image: v.optional(v.string()),
      email: v.optional(v.string()),
      emailVerificationTime: v.optional(v.number()),
      isAnonymous: v.optional(v.boolean()),
      role: v.optional(roleValidator),
    }).index("email", ["email"]),

    // ── AI settings (per user; NO credential field by construction) ──
    // The provider key is NOT stored here: it lives in `secrets` as AES-256-GCM
    // ciphertext. This row only ever carries non-secret configuration.
    settings: defineTable({
      userId: v.string(),
      llmProvider: v.optional(v.string()), // "openai" | "openai-compatible"
      llmBaseUrl: v.optional(v.string()),
      llmModel: v.optional(v.string()),
      llmMode: runModeValidator, // "demo" | "live"
      lastConnectionTest: v.optional(
        v.object({
          at: v.number(),
          ok: v.boolean(),
          error: v.optional(v.string()),
          model: v.optional(v.string()),
        }),
      ),
    }).index("by_user", ["userId"]),

    // ── Agents ──
    agents: defineTable({
      userId: v.string(),
      name: v.string(),
      description: v.optional(v.string()),
      goal: v.string(),
      role: v.optional(v.string()),
      instructions: v.optional(v.string()),
      domain: v.optional(v.string()),
      // Full canonical specification snapshot (source of truth for this version)
      specification: v.optional(v.any()),
      // Model config
      model: v.optional(
        v.object({
          provider: v.string(),
          name: v.string(),
          temperature: v.optional(v.number()),
          maxTokens: v.optional(v.number()),
        }),
      ),
      toolIds: v.array(v.string()),
      knowledge: v.array(
        v.object({
          id: v.string(),
          name: v.string(),
          type: v.string(),
          description: v.optional(v.string()),
        }),
      ),
      memory: v.optional(
        v.object({
          type: v.string(),
          description: v.optional(v.string()),
        }),
      ),
      workflow: v.array(
        v.object({
          id: v.string(),
          type: v.string(),
          name: v.string(),
          description: v.optional(v.string()),
          toolId: v.optional(v.string()),
        }),
      ),
      triggers: v.array(
        v.object({
          type: v.string(),
          config: v.optional(v.string()),
        }),
      ),
      output: v.optional(
        v.object({
          format: v.string(),
          description: v.optional(v.string()),
        }),
      ),
      permissions: v.object({
        mode: permissionModeValidator,
        requiresApproval: v.array(v.string()),
      }),
      guardrails: v.array(v.string()),
      approvalRules: v.array(v.string()),
      status: agentStatusValidator,
      version: v.number(),
      createdAt: v.number(),
      updatedAt: v.number(),
    })
      .index("by_user", ["userId"])
      .index("by_status", ["status"]),

    // ── Demo workspaces (real authenticated owners; Demo-execution scoped) ──
    // A demo workspace is NOT an anonymous identity: it always belongs to a
    // verified signed-in user and only records that owner's demo policy
    // (stricter quota, Demo execution default, no admin). Data stays in the
    // owner's own userId scope — there is no shared demo account.
    demoWorkspaces: defineTable({
      userId: v.string(),
      activatedAt: v.number(),
      status: v.union(v.literal("active"), v.literal("revoked")),
      runLimitPerHour: v.number(),
      /** Always false: a demo workspace has no administrative privileges. */
      admin: v.boolean(),
    }).index("by_user", ["userId"]),

    // ── Secrets (encrypted at rest; one row per owner + name) ──
    // `valueCipher` is AES-256-GCM ciphertext (`v1.<iv>.<tag>.<ciphertext>`).
    // The encryption key lives in the deployment environment, never here, and
    // no query returns the value: presence and metadata only.
    secrets: defineTable({
      userId: v.string(),
      /** Canonical name, e.g. "llm.apiKey" (see secretNames.ts). */
      name: v.string(),
      valueCipher: v.string(),
      createdAt: v.number(),
      updatedAt: v.number(),
    })
      .index("by_user", ["userId"])
      .index("by_user_name", ["userId", "name"]),

    // ── Agent versions (immutable snapshots) ──
    agentVersions: defineTable({
      agentId: v.id("agents"),
      version: v.number(),
      specification: v.any(),
      note: v.optional(v.string()),
      createdAt: v.number(),
    }).index("by_agent", ["agentId"]),

    // ── Tools (Registry: definitions; executors live in the engine) ──
    tools: defineTable({
      name: v.string(),
      description: v.string(),
      category: v.string(),
      inputSchema: v.any(),
      outputSchema: v.any(),
      permissions: v.array(v.string()),
      riskLevel: riskLevelValidator,
      requiresApproval: v.boolean(),
      enabled: v.boolean(),
      isBuiltin: v.boolean(),
      executor: v.optional(v.string()), // engine executor id: http, web_search, ...
      executable: v.optional(v.boolean()), // whether real execution is wired here
      mockResponse: v.optional(v.any()),
    })
      .index("by_category", ["category"])
      .index("by_builtin", ["isBuiltin"]),

    // ── Deployments (interfaces around the existing engine, never a copy of it) ──
    // A deployment pins an IMMUTABLE agent version to an environment. Editing
    // the agent creates a new version and never moves an existing deployment.
    deployments: defineTable({
      userId: v.string(),
      agentId: v.id("agents"),
      agentVersionId: v.id("agentVersions"),
      agentVersion: v.number(),
      name: v.string(),
      environment: v.string(),
      status: deploymentStatusValidator,
      // Run mode snapshot taken at deploy time (no silent Live→Demo fallback).
      mode: runModeValidator,
      /** Public route this deployment is reachable at (real, served by http.ts). */
      endpointPath: v.string(),
      webhookPath: v.string(),
      /** Tool requirements resolved by the compiler for the pinned version. */
      requiredTools: v.array(
        v.object({
          toolId: v.string(),
          toolName: v.string(),
          status: v.string(),
          autoEnabled: v.boolean(),
          requiredConfiguration: v.array(v.string()),
        }),
      ),
      /**
       * Knowledge pin: the READY document ids that existed when this deployment
       * was published. Runs of this deployment retrieve only these documents, so
       * editing the agent's knowledge base later cannot change what a deployed
       * version answers with. Absent = a deployment created before pinning (it
       * keeps the live corpus until it is re-deployed).
       */
      knowledgeDocumentIds: v.optional(v.array(v.string())),
      /** Non-secret configuration metadata of the pinned version. */
      configuration: v.object({
        model: v.string(),
        provider: v.string(),
        permissionMode: v.string(),
        requiresApproval: v.array(v.string()),
        knowledgeSources: v.number(),
        workflowSteps: v.number(),
        toolCount: v.number(),
        runtimeVersion: v.string(),
        pinnedAt: v.number(),
      }),
      lastError: v.optional(
        v.object({
          code: v.string(),
          message: v.string(),
          at: v.number(),
        }),
      ),
      createdAt: v.number(),
      deployedAt: v.number(),
      disabledAt: v.optional(v.number()),
      updatedAt: v.number(),
    })
      .index("by_user", ["userId"])
      .index("by_agent", ["agentId"])
      .index("by_status", ["status"]),

    // ── Deployment API credentials ──
    // Only a SHA-256 hash is stored: the raw secret is returned exactly once at
    // creation, never persisted, never logged and never exposed by queries.
    apiKeys: defineTable({
      userId: v.string(),
      deploymentId: v.id("deployments"),
      name: v.string(),
      /** Display prefix + last 4 characters of the raw secret. */
      prefix: v.string(),
      last4: v.string(),
      keyHash: v.string(),
      scope: v.string(),
      createdAt: v.number(),
      lastUsedAt: v.optional(v.number()),
      revokedAt: v.optional(v.number()),
      rotatedFrom: v.optional(v.string()),
    })
      .index("by_hash", ["keyHash"])
      .index("by_deployment", ["deploymentId"])
      .index("by_user", ["userId"]),

    // ── Schedules (real triggers of the ONE runtime) ──
    // A schedule pins an agent version, an input and a run mode, and is fired by
    // the Convex cron, which sweeps due schedules every 5 minutes
    // (`SCHEDULE_SWEEP_INTERVAL_MINUTES` in lib/agent/schedulerPolicy.ts →
    // convex/crons.ts → schedules.tick). The minimum USER cadence is 15 minutes.
    schedules: defineTable({
      userId: v.string(),
      agentId: v.id("agents"),
      /** Version the schedule fires; re-pinned on every explicit edit. */
      agentVersion: v.number(),
      name: v.string(),
      cadence: scheduleCadenceValidator,
      input: v.string(),
      mode: runModeValidator,
      enabled: v.boolean(),
      nextRunAt: v.number(),
      lastRunAt: v.optional(v.number()),
      lastExecutionId: v.optional(v.id("executions")),
      lastStatus: v.optional(v.string()),
      lastError: v.optional(v.string()),
      runCount: v.number(),
      createdAt: v.number(),
      updatedAt: v.number(),
    })
      .index("by_user", ["userId"])
      .index("by_agent", ["agentId"])
      .index("by_due", ["enabled", "nextRunAt"]),

    // ── Executions ──
    executions: defineTable({
      agentId: v.id("agents"),
      agentVersion: v.number(),
      /** Immutable version snapshot the run was compiled from (pinning proof). */
      agentVersionId: v.optional(v.id("agentVersions")),
      userId: v.string(),
      /** Set when the run came from a deployment (external API / webhook). */
      deploymentId: v.optional(v.id("deployments")),
      origin: v.optional(executionOriginValidator),
      /** Caller-supplied metadata from the external API (non-secret). */
      metadata: v.optional(v.string()),
      input: v.string(),
      status: executionStatusValidator,
      mode: runModeValidator, // demo | live
      output: v.optional(v.string()),
      error: v.optional(
        v.object({
          code: v.string(),
          message: v.string(),
        }),
      ),
      startedAt: v.number(),
      completedAt: v.optional(v.number()),
      duration: v.optional(v.number()),
      tokenUsage: v.optional(
        v.object({
          prompt: v.number(),
          completion: v.number(),
          total: v.number(),
        }),
      ),
      // Context saved when the run paused for approval
      pendingApprovalId: v.optional(v.id("approvals")),
      /**
       * Run state captured at an approval gate (conversation so far, counters,
       * pending tool call). It is what makes the resume continue the SAME agent
       * loop instead of executing a tool in isolation, and it is cleared as soon
       * as the run reaches a terminal state.
       */
      pendingState: v.optional(v.any()),
      /** Last liveness mark; drives stuck-run recovery (EXECUTION_TIMEOUT). */
      lastHeartbeatAt: v.optional(v.number()),
      // Compiled runtime snapshot identifiers used for the run
      toolIdsUsed: v.optional(v.array(v.string())),
    })
      .index("by_agent", ["agentId"])
      .index("by_user", ["userId"])
      .index("by_status", ["status"])
      .index("by_user_status", ["userId", "status"])
      .index("by_deployment", ["deploymentId"]),

    // ── Execution Steps (event trace) ──
    executionSteps: defineTable({
      executionId: v.id("executions"),
      order: v.number(),
      type: v.string(), // input | reasoning | tool_call | observation | approval | output | error
      name: v.string(),
      status: v.string(), // completed | awaiting-approval | failed | skipped
      input: v.optional(v.any()),
      output: v.optional(v.any()),
      toolCall: v.optional(
        v.object({
          toolId: v.string(),
          toolName: v.string(),
          input: v.any(),
          output: v.any(),
          durationMs: v.optional(v.number()),
        }),
      ),
      timestamp: v.number(),
      duration: v.optional(v.number()),
      requiresApproval: v.boolean(),
      approved: v.optional(v.boolean()),
    }).index("by_execution", ["executionId"]),

    // ── Approvals ──
    approvals: defineTable({
      executionId: v.id("executions"),
      stepOrder: v.number(),
      toolName: v.string(),
      reason: v.string(),
      toolInput: v.optional(v.any()),
      status: v.union(
        v.literal("pending"),
        v.literal("approved"),
        v.literal("rejected"),
        v.literal("expired"),
      ),
      decidedAt: v.optional(v.number()),
      /** A pending gate only stays valid until this instant. */
      expiresAt: v.number(),
      /** When the human was notified about this gate (auditability). */
      notifiedAt: v.optional(v.number()),
      createdAt: v.number(),
    })
      .index("by_execution", ["executionId"])
      .index("by_status", ["status"]),

    // ── Approval notifications (delivery audit trail) ──
    // One row per delivery attempt, so "was a human really told?" is answerable
    // from the database and not only from logs. The payload sent never contains
    // a secret; the target is the owner's own encrypted webhook.
    approvalNotifications: defineTable({
      approvalId: v.id("approvals"),
      executionId: v.id("executions"),
      userId: v.string(),
      channel: v.string(), // "webhook"
      /** Host only: the full target URL stays encrypted at rest. */
      targetHost: v.string(),
      /** Stable per-approval key, so a retry can never deliver twice. */
      idempotencyKey: v.string(),
      status: v.union(
        v.literal("pending"),
        v.literal("delivered"),
        v.literal("failed"),
        v.literal("skipped"),
      ),
      attempts: v.number(),
      httpStatus: v.optional(v.number()),
      /** Coded outcome (never a credential, never a full URL). */
      detail: v.optional(v.string()),
      createdAt: v.number(),
      deliveredAt: v.optional(v.number()),
    })
      .index("by_approval", ["approvalId"])
      .index("by_execution", ["executionId"])
      .index("by_user", ["userId"]),

    // ── Knowledge documents (per agent) ──
    knowledgeDocuments: defineTable({
      agentId: v.id("agents"),
      userId: v.string(),
      name: v.string(),
      mimeType: v.string(),
      size: v.number(),
      status: v.union(v.literal("ready"), v.literal("processing"), v.literal("failed")),
      error: v.optional(v.string()),
      chunkCount: v.number(),
      createdAt: v.number(),
    }).index("by_agent", ["agentId"]),

    // ── Knowledge chunks (embedded; retrieval corpus) ──
    knowledgeChunks: defineTable({
      documentId: v.id("knowledgeDocuments"),
      agentId: v.id("agents"),
      index: v.number(),
      text: v.string(),
      vector: v.array(v.number()),
    }).index("by_document", ["documentId"]).index("by_agent", ["agentId"]),

    // ── Rate limit counters (fixed windows) ──
    // Minimal V1 cost/abuse guard: one row per (key, window), incremented
    // atomically inside a single mutation so concurrent callers cannot exceed a
    // limit. Deliberately NOT a billing system — no tiers, no balances.
    rateLimitCounters: defineTable({
      key: v.string(),
      windowStart: v.number(),
      count: v.number(),
      updatedAt: v.number(),
    }).index("by_key_window", ["key", "windowStart"]),

    // ── Evaluations ──
    evaluations: defineTable({
      agentId: v.id("agents"),
      name: v.string(),
      input: v.string(),
      expectedBehavior: v.string(),
      status: v.optional(v.string()), // pass | fail | pending
      lastResult: v.optional(
        v.object({
          at: v.number(),
          actual: v.string(),
          passed: v.boolean(),
        }),
      ),
      createdAt: v.number(),
    }).index("by_agent", ["agentId"]),
  },
  {
    schemaValidation: false,
  },
);

export default schema;
