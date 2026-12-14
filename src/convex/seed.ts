import { internalMutation, mutation, query, type MutationCtx } from "./_generated/server";
import { requireUserId } from "./authz";
import { toRegistryEntry } from "./registry";
import type { ToolRegistryEntry } from "../lib/agent/validation";

/**
 * Tools registry (definitions only — executors live in the engine layer).
 * seedTools is called automatically by the Architect actions, so a fresh
 * deployment gets the built-in registry and an EXISTING deployment gets its
 * built-in rows reconciled to the canonical definitions (see below) — no manual
 * migration step is required.
 */

interface ToolSeed {
  name: string;
  description: string;
  category: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  permissions: string[];
  riskLevel: "read" | "low" | "medium" | "high" | "critical";
  requiresApproval: boolean;
  executor: string;
  executable: boolean;
  mockResponse: unknown;
}

const TOOL_SEEDS: ToolSeed[] = [
  {
    name: "Web Search",
    description:
      'Search the web for current information (news, releases, prices, documentation). MANDATORY: every call MUST pass a non-empty "query" argument containing the ACTUAL search phrase derived from the user\'s task — never call this tool with empty arguments ({}). A call without a non-empty query is rejected and is NOT executed. In Live Mode it returns real ranked web results (title, url, snippet); a search that finds nothing is reported as a FAILED search, never as an empty success, so only a call that really returned results counts as a successful search.',
    category: "Web",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "The search query to run. Required and must be non-empty: derive it from the user's task (the topic plus what is being asked about it).",
        },
      },
      required: ["query"],
    },
    outputSchema: { type: "object", properties: { results: { type: "array", items: { type: "object", properties: { title: {}, url: {}, snippet: {} } } } } },
    permissions: ["read-only"],
    riskLevel: "read",
    requiresApproval: false,
    executor: "web_search",
    executable: true,
    mockResponse: {
      results: [
        { title: "AWS Cost Optimization Guide", url: "https://aws.amazon.com/cost-optimization", snippet: "Best practices for managing AWS cloud costs." },
        { title: "FinOps Framework Overview", url: "https://finops.org/framework", snippet: "A systematic approach to cloud financial management." },
      ],
    },
  },
  {
    name: "HTTP API",
    description: "Make real HTTP requests (GET/POST/PUT/DELETE) to any API in Live Mode.",
    category: "API",
    inputSchema: {
      type: "object",
      properties: {
        method: { type: "string", enum: ["GET", "POST", "PUT", "DELETE"] },
        url: { type: "string", description: "API endpoint URL" },
        headers: { type: "object", description: "Request headers" },
        body: { type: "object", description: "Request body" },
      },
      required: ["method", "url"],
    },
    outputSchema: { type: "object", properties: { status: { type: "number" }, data: { type: "object" } } },
    permissions: ["read-only", "read-create"],
    riskLevel: "low",
    requiresApproval: false,
    executor: "http",
    executable: true,
    mockResponse: { status: 200, data: { message: "Demo Mode response", timestamp: "1970-01-01T00:00:00.000Z" } },
  },
  {
    name: "Scheduler",
    description: "Schedule recurring runs of this agent. In Live Mode the runtime persists a REAL schedule (agent version, cadence, input, mode) that the server cron fires; the tool observation carries the schedule id and its next run.",
    category: "Automation",
    inputSchema: {
      type: "object",
      properties: {
        schedule: { type: "string", description: "Cron expression or interval (e.g. '0 8 * * *')" },
        task: { type: "string", description: "Task description" },
      },
      required: ["schedule", "task"],
    },
    outputSchema: { type: "object", properties: { scheduledId: { type: "string" }, nextRun: { type: "string" } } },
    permissions: ["read-only"],
    riskLevel: "read",
    requiresApproval: false,
    executor: "scheduler",
    executable: true,
    mockResponse: { scheduledId: "sch_demo_001", status: "recorded", note: "Demo Mode: scheduling recorded, not executed. Run in Live Mode to create a real schedule." },
  },
  {
    name: "AWS Cost Explorer",
    description: "Query AWS Cost Explorer for cost and usage data. Demo executor returns representative data; a real executor can be added without changing the runtime.",
    category: "Cloud",
    inputSchema: {
      type: "object",
      properties: {
        timePeriod: { type: "string", description: "e.g. 'last-30-days'" },
        groupBy: { type: "string", description: "e.g. 'SERVICE'" },
        filter: { type: "object" },
      },
      required: ["timePeriod"],
    },
    outputSchema: { type: "object", properties: { totalCost: { type: "number" }, currency: { type: "string" }, breakdown: { type: "array" } } },
    permissions: ["read-only"],
    riskLevel: "read",
    requiresApproval: false,
    executor: "mock",
    executable: false,
    mockResponse: {
      totalCost: 14523.67,
      currency: "USD",
      period: "last 30 days",
      breakdown: [
        { service: "Amazon EC2", cost: 5234.12, change: "+23.5%" },
        { service: "Amazon S3", cost: 2156.89, change: "+5.2%" },
        { service: "Amazon RDS", cost: 3421.0, change: "+31.2%" },
        { service: "AWS Lambda", cost: 1234.56, change: "-2.1%" },
        { service: "Amazon CloudFront", cost: 890.34, change: "+8.7%" },
      ],
    },
  },
  {
    name: "Email Sender",
    description: "Send emails to recipients. Delivery requires configuring a notification provider; until then execution is clearly reported as not available.",
    category: "Communication",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "Recipient email address" },
        subject: { type: "string" },
        body: { type: "string" },
        format: { type: "string", enum: ["text", "html"] },
      },
      required: ["to", "subject", "body"],
    },
    outputSchema: { type: "object", properties: { messageId: { type: "string" }, status: { type: "string" } } },
    permissions: ["read-create"],
    riskLevel: "medium",
    requiresApproval: true,
    executor: "notify",
    executable: false,
    mockResponse: { messageId: "msg_demo_001", status: "demo", note: "Demo Mode: email not actually sent." },
  },
  {
    name: "ServiceNow API",
    description: "Read and update ServiceNow records (CMDB, incidents, changes) via its Table API. Demo executor returns representative data; wire real credentials in Live Mode.",
    category: "ITSM",
    inputSchema: {
      type: "object",
      properties: {
        table: { type: "string", description: "ServiceNow table (e.g. cmdb_ci, incident, change_request)" },
        method: { type: "string", enum: ["GET", "POST", "PATCH"], description: "HTTP method" },
        query: { type: "string", description: "Encoded query (e.g. active=true)" },
        body: { type: "object", description: "Record payload for writes" },
      },
      required: ["table", "method"],
    },
    outputSchema: { type: "object", properties: { records: { type: "array" }, count: { type: "number" } } },
    permissions: ["read-only", "read-modify"],
    riskLevel: "medium",
    requiresApproval: false,
    executor: "mock",
    executable: false,
    mockResponse: {
      records: [
        { sys_id: "demo001", name: "app-prod-01", class: "cmdb_ci_appl", environment: "production", last_discovered: "2024-01-12" },
        { sys_id: "demo002", name: "db-prod-01", class: "cmdb_ci_database", environment: "production", last_discovered: "2024-01-10" },
      ],
      count: 2,
    },
  },
  {
    name: "CRM Lookup",
    description: "Retrieve account, contact and opportunity data from a CRM system. Demo executor returns representative data.",
    category: "Business",
    inputSchema: {
      type: "object",
      properties: {
        entity: { type: "string", enum: ["account", "contact", "opportunity"] },
        id: { type: "string", description: "Record id" },
        search: { type: "string", description: "Free-text search" },
      },
      required: ["entity"],
    },
    outputSchema: { type: "object", properties: { records: { type: "array" } } },
    permissions: ["read-only"],
    riskLevel: "read",
    requiresApproval: false,
    executor: "mock",
    executable: false,
    mockResponse: {
      records: [
        { id: "acc_001", name: "Acme Corp", tier: "Enterprise", owner: "Sales Rep", openOpportunities: 2, lastContact: "2024-01-08" },
      ],
    },
  },
];

/**
 * Registry entries for the built-in tools WITHOUT touching the database.
 * Used by read-only contexts (queries) that must reason about tool
 * availability before the registry has been seeded.
 */
export function builtinRegistryEntries(): ToolRegistryEntry[] {
  return TOOL_SEEDS.map((tool) =>
    toRegistryEntry({
      _id: `builtin:${tool.name.toLowerCase().replace(/\s+/g, "_")}`,
      name: tool.name,
      description: tool.description,
      category: tool.category,
      inputSchema: tool.inputSchema,
      outputSchema: tool.outputSchema,
      permissions: tool.permissions,
      requiresApproval: tool.requiresApproval,
      enabled: true,
      isBuiltin: true,
      executor: tool.executor,
      executable: tool.executable,
      mockResponse: tool.mockResponse,
    }),
  );
}

// ── Canonical reconciliation of the built-in registry ────────────────────────
//
// Seeding only "when the table is empty" freezes whatever the FIRST version of
// the product wrote. A deployment seeded by an older release keeps built-in rows
// without the current `executor`/`executable` values — and the Architect
// capability gate (which derives capabilities from the registry, correctly)
// then reports a capability the product really has as missing.
//
// So seeding is a RECONCILIATION instead: for every canonical built-in tool the
// row is created if absent and otherwise patched field-by-field to the current
// definition. Nothing is deleted, custom tools are never touched, duplicates are
// not created, and a row that already matches is not written at all.

/** Fields the reconciliation owns: everything canonical EXCEPT `enabled`. */
const CANONICAL_FIELDS = [
  "description",
  "category",
  "inputSchema",
  "outputSchema",
  "permissions",
  "riskLevel",
  "requiresApproval",
  "executor",
  "executable",
  "mockResponse",
] as const;

/** Canonical patch shape (mirrors the built-in part of the tools table). */
export type BuiltinToolPatch = Partial<{
  description: string;
  category: string;
  inputSchema: unknown;
  outputSchema: unknown;
  permissions: string[];
  riskLevel: "read" | "low" | "medium" | "high" | "critical";
  requiresApproval: boolean;
  executor: string;
  executable: boolean;
  mockResponse: unknown;
}>;

/** What a reconciliation pass did (observable, so idempotency is testable). */
export interface BuiltinReconciliation {
  /** At least one canonical built-in row was created. */
  seeded: boolean;
  /** Canonical built-in tool count after reconciliation. */
  count: number;
  created: number;
  updated: number;
  unchanged: number;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((value, index) => deepEqual(value, b[index]));
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    const left = a as Record<string, unknown>;
    const right = b as Record<string, unknown>;
    const keys = Object.keys(left).sort();
    const other = Object.keys(right).sort();
    if (keys.length !== other.length || keys.some((key, index) => key !== other[index])) {
      return false;
    }
    return keys.every((key) => deepEqual(left[key], right[key]));
  }
  return false;
}

/**
 * The canonical fields that differ for one existing built-in row.
 * `enabled` is deliberately absent: an explicitly disabled built-in tool is
 * NEVER silently re-enabled by reconciliation (`isBuiltin` and `name` are the
 * row's identity and are not patchable either).
 */
export function builtinToolPatch(
  row: Record<string, unknown>,
  seed: ToolSeed,
): BuiltinToolPatch {
  const patch: Record<string, unknown> = {};
  const canonical = seed as unknown as Record<string, unknown>;
  for (const field of CANONICAL_FIELDS) {
    if (!deepEqual(row[field], canonical[field])) patch[field] = canonical[field];
  }
  return patch as BuiltinToolPatch;
}

/**
 * The reconciliation itself, shared by BOTH entry points (`seedTools` for an
 * authenticated client/action, `reconcileBuiltinTools` for internal execution
 * paths) so the logic exists exactly once.
 */
async function reconcileBuiltinToolsIn(ctx: {
  db: MutationCtx["db"];
}): Promise<BuiltinReconciliation> {
    const existing = await ctx.db
      .query("tools")
      .withIndex("by_builtin", (q) => q.eq("isBuiltin", true))
      .collect();

    // Stable identity of a built-in tool is its NAME within the built-in rows.
    // Rows that are already duplicated are left as they are (nothing is
    // deleted), and the first row wins — reconciliation never adds a duplicate.
    const byName = new Map<string, (typeof existing)[number]>();
    for (const row of existing) {
      if (!byName.has(row.name)) byName.set(row.name, row);
    }

    let created = 0;
    let updated = 0;
    let unchanged = 0;
    for (const seed of TOOL_SEEDS) {
      const row = byName.get(seed.name);
      if (!row) {
        await ctx.db.insert("tools", { ...seed, enabled: true, isBuiltin: true });
        created += 1;
        continue;
      }
      const patch = builtinToolPatch(row as unknown as Record<string, unknown>, seed);
      if (Object.keys(patch).length === 0) {
        unchanged += 1;
        continue;
      }
      await ctx.db.patch(row._id, patch);
      updated += 1;
    }

    return {
      seeded: created > 0,
      count: TOOL_SEEDS.length,
      created,
      updated,
      unchanged,
    };
}

/**
 * Reconcile the built-in tool registry with the canonical definitions.
 * Idempotent, additive-only (never deletes), and safe to call from the client
 * and from actions; it requires an authenticated caller because the registry is
 * global.
 */
export const seedTools = mutation({
  args: {},
  handler: async (ctx): Promise<BuiltinReconciliation> => {
    await requireUserId(ctx);
    return await reconcileBuiltinToolsIn(ctx);
  },
});

/**
 * Server-only reconciliation for callers that have NO session: a deployment run
 * (external API / webhook) or a scheduled execution. INTERNAL by construction —
 * no client can call it, and it cannot do anything but restore the canonical
 * built-in definitions: `enabled`, custom/non-builtin tools, identity and every
 * other table are untouched. The runtime invokes it at the start of an
 * execution, BEFORE tool resolution, so an execution never runs against stale
 * built-in rows (see the reconciliation note above).
 */
export const reconcileBuiltinTools = internalMutation({
  args: {},
  handler: async (ctx): Promise<BuiltinReconciliation> => await reconcileBuiltinToolsIn(ctx),
});

/** Listing for authenticated users (used by Tools page). */
export const listTools = query({
  args: {},
  handler: async (ctx) => {
    await requireUserId(ctx);
    return await ctx.db.query("tools").collect();
  },
});

/** Backwards-compatible alias for older references. */
export const seedToolsIfEmpty = seedTools;
