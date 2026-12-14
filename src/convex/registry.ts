import type { ToolRegistryEntry } from "../lib/agent/validation";

/**
 * Server-side bridge between the Convex tools table and the pure engine
 * registry contract. Validation, Tool Dependency Resolution, the Compiler and
 * the Runtime all resolve tools exclusively through this — no tool is
 * hardcoded anywhere else, and the registry is the single source of truth for
 * what exists, what is enabled and what still needs configuration.
 */

export interface ToolRow {
  _id: string;
  name: string;
  description: string;
  category: string;
  inputSchema: unknown;
  outputSchema: unknown;
  permissions: string[];
  requiresApproval: boolean;
  enabled: boolean;
  isBuiltin: boolean;
  executor?: string;
  executable?: boolean;
  mockResponse?: unknown;
}

/**
 * Configuration a tool still needs before it can run for real (Live Mode).
 * A tool with a real executor needs nothing; a tool without one is explicit
 * about what has to be wired instead of failing with a generic error.
 */
export function requiresConfigurationFor(
  row: Pick<ToolRow, "executor" | "name" | "category" | "executable">,
): string[] {
  if (row.executable === true) return [];
  const executor = row.executor || executorForTool(row);
  switch (executor) {
    case "http":
    case "web_search":
      return [];
    case "notify":
      return ["notification-provider"];
    case "scheduler":
      // The scheduler backend IS this deployment: the runtime persists a real
      // schedule (`schedules` table) and the Convex cron fires it. Nothing left
      // to configure.
      return [];
    default:
      return ["live-credentials"];
  }
}

export function toRegistryEntry(row: ToolRow): ToolRegistryEntry {
  const entry: ToolRegistryEntry = {
    toolId: row.name.toLowerCase().replace(/\s+/g, "_"),
    name: row.name,
    description: row.description,
    inputSchema: (row.inputSchema as Record<string, unknown>) || {},
    outputSchema: (row.outputSchema as Record<string, unknown>) || {},
    requiresApproval: row.requiresApproval === true,
    enabled: row.enabled !== false,
    executable: row.executable === true,
    executor: row.executor || "mock",
    category: row.category,
    // mockResponse travels with the binding for Demo Mode execution
    ...(row.mockResponse !== undefined ? { mockResponse: row.mockResponse } : {}),
  };
  // Permission scopes travel with the entry so the compiler can decide whether
  // the agent's permission mode actually authorizes the tool.
  return Object.assign(entry, {
    permissions: row.permissions || [],
    requiresConfiguration: requiresConfigurationFor(row),
  });
}

/** Canonical registry entries from tool rows (used by every server caller). */
export function buildRegistry(rows: ToolRow[]): ToolRegistryEntry[] {
  return rows.map(toRegistryEntry);
}

/** Executor id for a tool row: real executors for wired tools, mock otherwise. */
export function executorForTool(row: Pick<ToolRow, "executor" | "name" | "category">): string {
  if (row.executor) return row.executor;
  const n = row.name.toLowerCase();
  if (n.includes("http") || n.includes("api")) return "http";
  if (n.includes("search")) return "web_search";
  if (n.includes("schedul")) return "scheduler";
  if (n.includes("email") || n.includes("notif")) return "notify";
  return "mock";
}

/**
 * Executability truth: HTTP, Web Search and Scheduler are really wired in this
 * deployment (the scheduler creates real persisted schedules that the cron runs).
 */
export function isExecutableTool(row: Pick<ToolRow, "executor" | "name" | "category">): boolean {
  const executor = executorForTool(row);
  return executor === "http" || executor === "web_search" || executor === "scheduler";
}
