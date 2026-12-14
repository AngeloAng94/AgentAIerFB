import { v } from "convex/values";
import { query } from "./_generated/server";
import { getAuthUserId } from "@convex-dev/auth/server";
import { isOwned } from "./authz";
import { buildRegistry, type ToolRow } from "./registry";
import { builtinRegistryEntries } from "./seed";
import { compileSpecification } from "../lib/agent/compiler";
import { toSpecificationInput } from "../lib/agent/resolution";
import { credentialStatus, type SettingsLike } from "./llmConfig";
import { SECRET_LLM_API_KEY } from "./secretNames";

/**
 * Agent readiness preflight — the Test Lab's ground truth.
 *
 * Runs the SAME pipeline the runtime runs (Validation → Dependency Resolution
 * → Compiler) without executing anything, and reports:
 *   • whether the agent can run at all (and why not);
 *   • every tool the agent needs, with its readiness;
 *   • which tools were enabled automatically by dependency resolution;
 *   • the mode (demo/live) the next run would use.
 *
 * This is what lets the UI say "Agent cannot run yet — required tools: …" with
 * a "Configure tools" action instead of surfacing a generic LLM error.
 */
export const check = query({
  args: { agentId: v.id("agents") },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const agent = await ctx.db.get(args.agentId);
    if (!agent || !isOwned(agent.userId, userId)) return null;

    // Registry: the seeded table when available, otherwise the built-in
    // definitions (a query cannot seed, and readiness must still be correct).
    const rows = (await ctx.db.query("tools").collect()) as unknown as ToolRow[];
    const registry = rows.length > 0 ? buildRegistry(rows) : builtinRegistryEntries();

    const settingsRow = await ctx.db
      .query("settings")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .first();
    // Readiness must reflect the encrypted vault: only the PRESENCE of the
    // owner's stored key is inspected (no decryption outside a Node action).
    const secrets = await ctx.db
      .query("secrets")
      .withIndex("by_user", (q) => q.eq("userId", String(userId)))
      .collect();
    const credentials = credentialStatus(
      settingsRow as SettingsLike | null,
      secrets.some((secret) => secret.name === SECRET_LLM_API_KEY),
    );
    const live = credentials.live;

    const compiled = compileSpecification(
      toSpecificationInput(agent as unknown as Record<string, unknown>),
      { registry, liveMode: live },
    );

    return {
      ok: compiled.ok,
      mode: live ? ("live" as const) : ("demo" as const),
      errorCode: compiled.errorCode ?? null,
      errors: compiled.errors,
      requiredTools: compiled.requiredTools,
      autoEnabled: compiled.resolution.autoEnabled,
      issues: compiled.validation.issues.map((issue) => ({
        severity: issue.severity,
        code: issue.code,
        message: issue.message,
        toolId: issue.details?.toolId ?? null,
        workflowStep: issue.details?.workflowStep ?? null,
        requiredConfiguration: issue.details?.requiredConfiguration ?? [],
      })),
      boundTools: compiled.config?.tools.map((t) => t.toolId) ?? [],
    };
  },
});
