import type { ActionCtx } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { getAuthUserId } from "@convex-dev/auth/server";
import { resolveOwnerConfig, type VaultRow } from "./secretVault";
import { SECRET_LLM_API_KEY } from "./secretNames";
import { buildRegistry, type ToolRow } from "./registry";
import { builtinRegistryEntries } from "./seed";
import type { LLMConfig } from "./llmConfig";
import type { IndexedDocument } from "../lib/agent/knowledge";

/**
 * Runtime context loaders — the system prompt, the effective LLM config, the
 * tool registry and the knowledge corpus.
 *
 * Split out of `runtime.ts` so the execution loop reads as the loop. Nothing
 * here decides anything: it only loads server-side state for the run.
 */

// ── Runtime system prompt ────────────────────────────────────────────────────

export const RUNTIME_SYSTEM_PROMPT = `You are an AI agent executing a task, one turn at a time.

ROLE: {role}
AGENT NAME: {name}
GOAL: {goal}
INSTRUCTIONS: {instructions}
GUARDRAILS:
- {guardrails}

AVAILABLE TOOLS (resolve calls only through these):
{tools}

KNOWLEDGE:
{knowledge}

{contextBlock}

Answer every turn with EXACTLY ONE JSON object.

To use a tool:
{
  "reasoning": "A brief, user-facing explanation of why this tool is needed (no private chain-of-thought)",
  "toolId": "one_of_the_available_tool_ids",
  "toolInput": { "...": "matches that tool's input schema" },
  "requiresApproval": false
}

To finish:
{
  "reasoning": "A brief, user-facing explanation of the result (no private chain-of-thought)",
  "finalOutput": "The final answer/report for the user"
}

RULES:
- Follow the instructions and guardrails strictly.
- The runtime executes the tool you request and returns its real result to you as an observation in the next turn.
- Use the observations you receive: never claim a result you have not observed.
- Call one tool per turn; keep calling tools until you can answer, then return finalOutput.
- Set requiresApproval=true on steps that take consequential external actions (email, external writes).
- Return valid JSON only, no markdown.`;

export function fillTemplate(template: string, vars: Record<string, string>): string {
  let result = template;
  for (const [key, value] of Object.entries(vars)) {
    result = result.split(`{${key}}`).join(value);
  }
  return result;
}

// ── Effective LLM config (server-side) ───────────────────────────────────────

export async function loadEffectiveConfig(
  ctx: ActionCtx,
): Promise<{ config: LLMConfig; userId: string | null }> {
  const userId = await getAuthUserId(ctx);
  if (!userId) return { config: await resolveOwnerConfig(null, null), userId: null };
  const owner = String(userId);
  // Settings carry no credential: the key is decrypted from the owner's vault
  // row, inside this Node action, for this run only.
  const raw = (await ctx.runQuery(internal.settings.getRaw, {})) as Record<string, unknown> | null;
  const vault = (await ctx.runQuery(internal.secretStore.readForOwner, {
    userId: owner,
    name: SECRET_LLM_API_KEY,
  })) as VaultRow | null;
  // Owner-level policy travels with the resolution: a demo workspace never
  // spends the deployment's platform credential (lib/agent/demoWorkspace).
  const demoAccount = (await ctx.runQuery(internal.demoWorkspace.isDemoOwner, {
    userId: owner,
  })) as boolean;
  return { config: await resolveOwnerConfig(raw, vault, { demoAccount }), userId: owner };
}

// ── Registry from tool rows ──────────────────────────────────────────────────

export async function loadRegistry(ctx: ActionCtx) {
  // Read-only load that works with OR without a Convex Auth identity: a
  // deployment run (external API / webhook) has no session, so the
  // session-scoped seed/list wrappers would fail with AUTH_REQUIRED. The
  // registry is the same global built-in set for every caller; when the table
  // has not been seeded yet (a read path cannot seed) the built-in definitions
  // are used directly — exactly like the Test Lab preflight does.
  const rows = (await ctx.runQuery(internal.tools.listInternal, {})) as unknown as ToolRow[];
  // Same bridge the architect preflight uses: enabled + requiresConfiguration
  // travel with every entry, so resolution and compilation agree everywhere.
  return rows.length > 0 ? buildRegistry(rows) : builtinRegistryEntries();
}

// ── Knowledge corpus from Convex chunks ──────────────────────────────────────

export async function loadKnowledgeCorpus(
  ctx: ActionCtx,
  agentId: Id<"agents">,
  ownerId: string,
  /** Pinned knowledge: only these documents are part of this version's corpus. */
  pinnedDocumentIds?: string[],
): Promise<IndexedDocument[]> {
  // The owner is passed explicitly so a deployment run (no session) can load
  // its own corpus; a session run passes the session user, preserving the
  // original ownership check.
  const rows = (await ctx.runQuery(internal.knowledge.getCorpus, {
    agentId,
    userId: ownerId,
  })) as unknown as Array<{
    _id: string;
    name: string;
    chunks: Array<{ index: number; text: string; vector: number[] }>;
  }>;
  const selected =
    pinnedDocumentIds === undefined
      ? rows
      : rows.filter((doc) => pinnedDocumentIds.includes(String(doc._id)));
  return selected.map((doc) => ({
    id: doc._id,
    name: doc.name,
    chunks: doc.chunks.map((c) => ({ index: c.index, text: c.text, vector: c.vector })),
  }));
}
