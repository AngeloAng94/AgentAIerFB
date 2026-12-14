"use node";

/**
 * Agent Architect — natural language → AgentSpecification.
 *
 * Pipeline: Prompt → Intent Analysis → AgentSpecification → Validation →
 * Compilation. The LLM generates structured specifications (no keyword
 * matching as the primary mechanism); when no live LLM is configured the
 * Demo Mode fallback in demo.ts keeps the product usable and is labelled
 * as Demo in the UI.
 *
 * Deterministic normalization/repair of LLM output happens in normalize.ts
 * (shared with the frontend), so UI and backend always agree on the spec.
 */

import { action } from "./_generated/server";
import type { ActionCtx } from "./_generated/server";
import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { api, internal } from "./_generated/api";
import { assertLiveReady, chatCompletion, parseJSONResponse, resolveConfig, isLive } from "./llm";
import { resolveOwnerConfig, type VaultRow } from "./secretVault";
import { SECRET_LLM_API_KEY } from "./secretNames";
import { demoCompletion } from "./demo";
import { requireUserId } from "./authz";
import { normalizeToSpecification } from "../lib/agent/normalize";
import { compileSpecification } from "../lib/agent/compiler";
import { dropUnresolvedToolReferences } from "../lib/agent/resolution";
import type { AgentSpec } from "../lib/agent/spec";
import { buildRegistry, type ToolRow } from "./registry";
import {
  analyzeFeasibility,
  capabilitySnapshotFromTools,
  type FeasibilityResult,
} from "../lib/agent/feasibility";

const ARCHITECT_SYSTEM_PROMPT = `You are the Agent Architect inside an AI Agent Operating System. Analyze the user's natural-language description of an agent they want, and produce a structured intent analysis as JSON:

{
  "goal": "The primary goal of this agent in one clear sentence",
  "domain": "Business domain (e.g., FinOps, IT, Customer Support, HR, Research, Sales, Compliance)",
  "role": "The professional role this agent plays (e.g., cloud cost analyst, support assistant)",
  "tasks": ["specific tasks the agent should perform"],
  "requiredCapabilities": ["high-level capabilities needed"],
  "requiredTools": ["tool names from the AVAILABLE TOOLS list"],
  "knowledgeRequirements": ["knowledge/document types the agent needs"],
  "dataRequirements": ["data inputs the agent needs"],
  "actions": ["actions the agent will take"],
  "triggers": ["when/how the agent is triggered: manual, schedule, or event"],
  "outputs": ["what the agent produces"],
  "risks": ["potential risks or concerns"],
  "permissionsRequired": ["what permissions are needed"],
  "missingInformation": ["AT MOST 1-2 questions, only if critical information is genuinely missing; otherwise empty"],
  "suggestedName": "A concise, descriptive name for the agent",
  "suggestedDescription": "A one-paragraph description of what this agent does"
}

RULES:
- The agent can be ANYTHING the user describes — general-purpose, not limited to any domain.
- Only ask clarifying questions when truly essential. Most descriptions are clear enough.
- Return valid JSON only, no markdown.`;

const SPEC_GENERATION_PROMPT = `You are the Agent Architect inside an AI Agent Operating System. Given a confirmed goal, domain, role, and any user answers, generate a complete AgentSpecification as JSON:

{
  "name": "Agent Name",
  "description": "One-paragraph description of what the agent does",
  "goal": "Primary goal in one sentence",
  "role": "Professional role of the agent (e.g., 'cloud cost analyst')",
  "instructions": "Detailed system instructions: how the agent should behave, prioritize, and handle edge cases",
  "domain": "Business domain",
  "model": { "provider": "openai", "name": "gpt-4o", "temperature": 0.3, "maxTokens": 4096 },
  "tools": [
    { "toolId": "lowercase_with_underscores", "toolName": "Registry Tool Name", "enabled": true }
  ],
  "knowledge": [
    { "id": "knowledge_1", "name": "Knowledge Source Name", "type": "document|url|database|api", "description": "What it contains" }
  ],
  "memory": { "type": "short-term|long-term|none", "description": "What the agent remembers" },
  "workflow": [
    { "id": "step_1", "type": "input|reasoning|tool_call|approval|output", "name": "Step name", "description": "What happens", "toolId": null }
  ],
  "triggers": [ { "type": "manual|schedule|webhook", "config": "Details" } ],
  "output": { "format": "text|report|json", "description": "Output format description" },
  "permissions": { "mode": "read-only|read-create|read-modify|full-access", "requiresApproval": ["tool names needing approval"] },
  "guardrails": ["Specific rules the agent must follow"],
  "humanApproval": false,
  "status": "draft"
}

RULES:
- toolId MUST be the lowercase/underscore version of a tool name from the AVAILABLE TOOLS list.
- A toolId that is not literally present in the AVAILABLE TOOLS list makes the agent unable to run: never invent, guess, rename, translate or abbreviate a tool name. If a capability the user asked for is not in that list, leave the step without a toolId and say so in the agent description instead.
- KNOWLEDGE SOURCES ARE NOT TOOLS: the entries in "knowledge" are retrieval sources that this platform indexes and injects into the model context automatically at execution. Never represent reading, analyzing, searching or querying documents/knowledge as a tool — put that capability in the "knowledge" entries and in the step description, and emit no toolId for it.
- workflow must have 4-8 steps; include an approval step if the agent takes consequential actions or sends communications.
- requiresApproval must list tool names that need human sign-off (e.g., email, external writes).
- guardrails must be specific to the agent's purpose and risks.
- NEVER substitute a different capability for the one the user asked for: a database request is not a web-search request, and a local-machine request is not a generic HTTP request. If a capability is not in the AVAILABLE TOOLS list, say so in the agent description instead of inventing a replacement tool.
- Stay inside the ORIGINAL request: do not broaden, rename or re-scope the agent's purpose.
- Return valid JSON only, no markdown.`;

/**
 * A row of the tool registry as the Architect reads it. The registry — not this
 * file — is the source of truth for capabilities, so the fields the feasibility
 * gate derives capabilities from (`executor`, `executable`, `enabled`) are part
 * of the shape rather than dropped by the type.
 */
interface ToolListRow {
  name: string;
  description: string;
  category?: string;
  executor?: string;
  executable?: boolean;
  enabled?: boolean;
  requiresConfiguration?: string[];
}

function toolListText(tools: ToolListRow[]): string {
  return tools.map((t) => `- ${t.name}: ${t.description}`).join("\n");
}

/**
 * Load the effective LLM config for the current user (encrypted vault or env).
 * The provider key is decrypted here, inside the Node action, for this call only.
 */
async function loadEffectiveConfig(ctx: ActionCtx): Promise<ReturnType<typeof resolveConfig>> {
  const userId = await getAuthUserId(ctx);
  const raw = (await ctx.runQuery(internal.settings.getRaw, {})) as Record<
    string,
    unknown
  > | null;
  const vault = userId
    ? ((await ctx.runQuery(internal.secretStore.readForOwner, {
        userId: String(userId),
        name: SECRET_LLM_API_KEY,
      })) as VaultRow | null)
    : null;
  // A demo workspace never spends the deployment's platform credential (see
  // lib/agent/demoWorkspace): the flag travels with the owner resolution.
  const demoAccount = userId
    ? ((await ctx.runQuery(internal.demoWorkspace.isDemoOwner, {
        userId: String(userId),
      })) as boolean)
    : false;
  return await resolveOwnerConfig(raw, vault, { demoAccount });
}

/**
 * Feasibility gate — runs BEFORE any LLM call. A request this deployment cannot
 * execute is reported as a structured result instead of being turned into an
 * agent (and is never replaced by a different capability).
 */
function feasibilityOf(
  request: string,
  tools: ToolListRow[],
  liveLlm: boolean,
): FeasibilityResult {
  return analyzeFeasibility(
    request,
    capabilitySnapshotFromTools(tools, { liveLlm }),
  );
}

/**
 * Structured refusal in the shape the intent-analysis step already returns, so
 * every client (UI included) can render WHY nothing was generated. The user's
 * request is carried verbatim — the Architect never re-scopes it.
 */
function feasibilityAnalysis(feasibility: FeasibilityResult): Record<string, unknown> {
  return {
    goal: feasibility.request,
    domain: "Not executable in this deployment",
    role: "",
    tasks: [],
    requiredCapabilities: feasibility.requiredCapabilities,
    requiredTools: [],
    knowledgeRequirements: [],
    dataRequirements: [],
    actions: [],
    triggers: [],
    outputs: [],
    risks: [],
    permissionsRequired: [],
    missingInformation: [],
    suggestedName: "",
    suggestedDescription: feasibility.reason,
    classification: feasibility.classification,
    missingCapabilities: feasibility.missingCapabilities,
    reason: feasibility.reason,
    nextStep: feasibility.nextStep ?? null,
  };
}

export const analyzeIntent = action({
  args: {
    prompt: v.string(),
    conversationHistory: v.optional(
      v.array(
        v.object({
          role: v.union(v.literal("user"), v.literal("assistant")),
          content: v.string(),
        }),
      ),
    ),
  },
  handler: async (ctx, args) => {
    // Authorization: the caller identity comes from the session, never the payload.
    await requireUserId(ctx);
    await ctx.runMutation(api.seed.seedTools, {});
    const tools = (await ctx.runQuery(api.tools.list, {})) as unknown as ToolListRow[];
    const toolList = toolListText(tools.map((t) => ({ name: t.name, description: t.description })));
    const effective = await loadEffectiveConfig(ctx);
    const mode: "demo" | "live" = isLive(effective) ? "live" : "demo";

    // ── Feasibility gate (no LLM call yet) ──
    const feasibility = feasibilityOf(args.prompt, tools, mode === "live");
    if (!feasibility.executable) {
      return {
        analysis: feasibilityAnalysis(feasibility),
        mode,
        classification: feasibility.classification,
        feasibility,
      };
    }

    // Live Mode without a usable key is an explicit error, not a demo run.
    assertLiveReady(effective);

    const messages = [
      { role: "system" as const, content: `${ARCHITECT_SYSTEM_PROMPT}\n\nAVAILABLE TOOLS:\n${toolList}` },
      ...(args.conversationHistory || []),
      { role: "user" as const, content: args.prompt },
    ];

    // Live Mode never degrades silently into Demo Mode: a provider failure is
    // surfaced as an explicit structured error (LLM_AUTH, LLM_TIMEOUT, ...).
    let raw: string;
    if (mode === "live") {
      const response = await chatCompletion(effective, messages, {
        temperature: 0.3,
        maxTokens: 2048,
      });
      raw = response.content;
    } else {
      raw = demoCompletion(messages);
    }

    let analysis: Record<string, unknown>;
    try {
      analysis = parseJSONResponse<Record<string, unknown>>(raw);
    } catch {
      throw new Error(
        "SPEC_INVALID:The AI response could not be parsed as JSON. Please try again.",
      );
    }

    return {
      analysis,
      mode,
      classification: feasibility.classification,
      feasibility,
    };
  },
});

export const generateSpecification = action({
  args: {
    goal: v.string(),
    domain: v.string(),
    role: v.optional(v.string()),
    /** The user's ORIGINAL request, verbatim (intent preservation). */
    request: v.optional(v.string()),
    userAnswers: v.optional(
      v.array(v.object({ question: v.string(), answer: v.string() })),
    ),
  },
  handler: async (ctx, args) => {
    // Authorization: the caller identity comes from the session, never the payload.
    await requireUserId(ctx);
    await ctx.runMutation(api.seed.seedTools, {});
    // The registry is read as canonical ENTRIES too, not only as a display list:
    // it is what validates the tool references the model generates (see the
    // registry gate below).
    const rows = (await ctx.runQuery(api.tools.list, {})) as unknown as ToolRow[];
    const registry = buildRegistry(rows);
    const tools = rows as unknown as ToolListRow[];
    const toolList = toolListText(tools.map((t) => ({ name: t.name, description: t.description })));
    const effective = await loadEffectiveConfig(ctx);
    const requested = args.request?.trim() || args.goal;
    const mode: "demo" | "live" = isLive(effective) ? "live" : "demo";

    // ── Feasibility gate (no LLM call yet) ──
    // A specification is only generated for the request as asked: an
    // unsupported task returns the structured result instead of a substituted
    // "web search + HTTP API" agent.
    const feasibility = feasibilityOf(requested, tools, mode === "live");
    if (!feasibility.executable) {
      return {
        specification: null,
        mode,
        classification: feasibility.classification,
        feasibility,
      };
    }

    // Live Mode without a usable key is an explicit error, not a demo run.
    assertLiveReady(effective);

    const userAnswersText =
      args.userAnswers && args.userAnswers.length > 0
        ? "\n\nUser answers to clarifying questions:\n" +
          args.userAnswers.map((a) => `Q: ${a.question}\nA: ${a.answer}`).join("\n\n")
        : "";

    const messages = [
      { role: "system" as const, content: `${SPEC_GENERATION_PROMPT}\n\nAVAILABLE TOOLS:\n${toolList}` },
      {
        role: "user" as const,
        content: `Goal: ${args.goal}\nDomain: ${args.domain}\nRole: ${args.role || "assistant"}\nOriginal request (verbatim, do not re-scope): ${requested}${userAnswersText}`,
      },
    ];

    // Same rule as intent analysis: no silent Demo fallback while in Live Mode.
    let raw: string;
    if (mode === "live") {
      const response = await chatCompletion(effective, messages, {
        temperature: 0.4,
        maxTokens: 4096,
      });
      raw = response.content;
    } else {
      raw = demoCompletion(messages);
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = parseJSONResponse<Record<string, unknown>>(raw);
    } catch {
      throw new Error(
        "SPEC_INVALID:The AI specification could not be parsed as JSON. Please try again.",
      );
    }

    const normalized = normalizeToSpecification(parsed, {
      domain: args.domain,
      generator: mode === "demo" ? "architect-demo" : "architect-llm",
    });

    // ── Registry gate — the LAST step before the specification leaves here ──
    // Every tool reference (declared tools + workflow steps) is validated
    // against the canonical registry. This is the only point where an invented
    // tool can be stopped: Validation, Dependency Resolution, Readiness and the
    // Runtime all run AFTER the agent is persisted, so they can only report the
    // mismatch — never prevent an unrunnable agent from being saved. Unknown
    // references are removed (never replaced by a different tool) and reported
    // in `droppedTools`, so the user is told the capability is unavailable.
    const { spec, dropped } = dropUnresolvedToolReferences(normalized, registry);

    return {
      specification: spec,
      /** Capabilities the model asked for that this deployment does not have. */
      droppedTools: dropped,
      mode,
      classification: feasibility.classification,
      feasibility,
    };
  },
});

/**
 * Validate + compile an existing specification (Studio Validation panel and
 * tool dependency preflight). Runs the exact same pipeline the Runtime uses:
 * Validation → Dependency Resolution → Compiler.
 */
export const validateAndCompile = action({
  args: {
    specification: v.any(),
  },
  handler: async (ctx, args) => {
    // Authorization: the caller identity comes from the session, never the payload.
    await requireUserId(ctx);
    await ctx.runMutation(api.seed.seedTools, {});
    const rows = (await ctx.runQuery(api.tools.list, {})) as unknown as ToolRow[];
    const registry = buildRegistry(rows);

    const effective = await loadEffectiveConfig(ctx);
    const liveMode = isLive(effective);
    const result = compileSpecification(args.specification as Partial<AgentSpec>, {
      registry,
      liveMode,
    });

    return {
      ok: result.ok,
      validation: result.validation,
      config: result.config,
      errors: result.errors,
      // Structured tool resolution: the UI lists required tools from here and
      // opens the tool configuration screen instead of guessing an LLM error.
      errorCode: result.errorCode ?? null,
      requiredTools: result.requiredTools,
      mode: liveMode ? ("live" as const) : ("demo" as const),
    };
  },
});
