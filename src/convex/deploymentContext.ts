import type { QueryCtx } from "./_generated/server";
import { buildRegistry, type ToolRow } from "./registry";
import { builtinRegistryEntries } from "./seed";
import {
  credentialStatus,
  resolveConfig,
  type LLMConfig,
  type SettingsLike,
} from "./llmConfig";
import { SECRET_LLM_API_KEY } from "./secretNames";
import type { ToolRegistryEntry } from "../lib/agent/validation";

/**
 * Shared loaders for the deployment / export layer.
 *
 * They deliberately call the SAME registry bridge and the SAME LLM config
 * resolution the runtime uses (`buildRegistry` + `resolveConfig`), so a
 * deployment is always compiled and reported against the real registry. The
 * only duplication is the "seeded table or built-in definitions" fallback that
 * the Test Lab preflight also needs, because a read path cannot seed.
 *
 * `QueryCtx` accepts a mutation context too (its database writer is a reader),
 * so the same loaders serve queries and mutations.
 */
export type ReadCtx = QueryCtx;

export async function loadRegistryFor(ctx: ReadCtx): Promise<ToolRegistryEntry[]> {
  const rows = (await ctx.db.query("tools").collect()) as unknown as ToolRow[];
  return rows.length > 0 ? buildRegistry(rows) : builtinRegistryEntries();
}

export interface OwnerLlmContext {
  config: LLMConfig;
  /** Live Mode is configured AND usable. */
  live: boolean;
  hasApiKey: boolean;
  /** The mode selected in the owner's settings. */
  configuredMode: "demo" | "live";
}

export async function loadLlmConfigFor(ctx: ReadCtx, userId: string): Promise<OwnerLlmContext> {
  const row = await ctx.db
    .query("settings")
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .first();
  // The credential lives in the encrypted vault: only its PRESENCE is read here
  // (decryption happens in the Node runtime when a run actually needs the key).
  const secrets = await ctx.db
    .query("secrets")
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .collect();
  const vaultHasKey = secrets.some((secret) => secret.name === SECRET_LLM_API_KEY);
  const credentials = credentialStatus(row as SettingsLike | null, vaultHasKey);
  return {
    config: resolveConfig(row as never),
    live: credentials.live,
    hasApiKey: credentials.hasCredential,
    configuredMode: row?.llmMode === "live" ? "live" : "demo",
  };
}

/** Registry ids, for import validation and requirement checks. */
export function registryToolIds(registry: ToolRegistryEntry[]): string[] {
  return registry.map((entry) => entry.toolId);
}
