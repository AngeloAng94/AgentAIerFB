// ── AgentAIer engine: Specification normalization ────────────────────────────
// Deterministic repair of LLM output into the canonical AgentSpecification.
// Shared by the backend Architect and the frontend so UI and backend always
// agree on the shape. This is data repair — NOT keyword-based generation.

import type { AgentSpec, AgentSpecTool } from "./spec";
import { PERMISSION_MODES, WORKFLOW_STEP_TYPES } from "./spec";

type Loose = Record<string, unknown>;

function str(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function strArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === "string" && v.trim() !== "");
}

function toSlug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}

export interface NormalizeOptions {
  domain?: string;
  generator?: "architect-llm" | "architect-demo";
}

/**
 * Normalize an arbitrary LLM-generated object into a canonical spec.
 * Missing pieces get safe defaults; malformed pieces get repaired.
 */
export function normalizeToSpecification(raw: Loose, options: NormalizeOptions = {}): AgentSpec {
  const spec: AgentSpec = {
    name: str(raw.name, "Untitled Agent").trim() || "Untitled Agent",
    description: str(raw.description),
    goal: str(raw.goal) || str(raw.description),
    role: str(raw.role, "assistant"),
    instructions: str(raw.instructions),
    model: {
      provider: str((raw.model as Loose)?.provider, "openai") || "openai",
      name: str((raw.model as Loose)?.name, "gpt-4o") || "gpt-4o",
      temperature:
        typeof (raw.model as Loose)?.temperature === "number"
          ? ((raw.model as Loose).temperature as number)
          : 0.3,
      maxTokens:
        typeof (raw.model as Loose)?.maxTokens === "number"
          ? ((raw.model as Loose).maxTokens as number)
          : 4096,
    },
    tools: [],
    knowledge: [],
    workflow: [],
    permissions: {
      mode: PERMISSION_MODES.includes(str((raw.permissions as Loose)?.mode) as never)
        ? (str((raw.permissions as Loose)?.mode) as AgentSpec["permissions"]["mode"])
        : "read-only",
      requiresApproval: strArray((raw.permissions as Loose)?.requiresApproval),
    },
    guardrails: strArray(raw.guardrails),
    memory: {
      type: (["short-term", "long-term", "none"].includes(str((raw.memory as Loose)?.type))
        ? str((raw.memory as Loose)?.type)
        : "short-term") as AgentSpec["memory"]["type"],
      description: str((raw.memory as Loose)?.description) || undefined,
    },
    triggers: [],
    output: {
      format: str((raw.output as Loose)?.format, "text") || "text",
      description: str((raw.output as Loose)?.description) || undefined,
    },
    humanApproval: raw.humanApproval === true,
    metadata: {
      domain: str(raw.domain) || options.domain || undefined,
      createdAt: new Date().toISOString(),
      generator: options.generator || "architect-llm",
    },
    version: 1,
    status: "draft",
  };

  // Tools: accept objects or plain strings; derive toolId from toolName.
  const toolsRaw = Array.isArray(raw.tools) ? raw.tools : [];
  spec.tools = toolsRaw
    .map((t): AgentSpecTool | null => {
      if (typeof t === "string") {
        return { toolId: toSlug(t), toolName: t, enabled: true };
      }
      if (t && typeof t === "object") {
        const obj = t as Loose;
        const toolName = str(obj.toolName) || str(obj.name);
        const toolId = toSlug(str(obj.toolId) || toolName);
        if (!toolId) return null;
        return {
          toolId,
          toolName: toolName || toolId.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
          enabled: obj.enabled !== false,
          config: (obj.config as Record<string, unknown>) || undefined,
        };
      }
      return null;
    })
    .filter((t): t is AgentSpecTool => t !== null);
  const seen = new Set<string>();
  spec.tools = spec.tools.filter((t) => {
    if (seen.has(t.toolId)) return false;
    seen.add(t.toolId);
    return true;
  });

  // Knowledge
  const knowledgeRaw = Array.isArray(raw.knowledge) ? raw.knowledge : [];
  spec.knowledge = knowledgeRaw
    .map((k, i): AgentSpec["knowledge"][number] | null => {
      if (k && typeof k === "object") {
        const obj = k as Loose;
        const name = str(obj.name) || str(obj.type, `Knowledge ${i + 1}`);
        return {
          id: str(obj.id) || `knowledge_${i + 1}`,
          name,
          type: str(obj.type, "document") || "document",
          description: str(obj.description) || undefined,
        };
      }
      return null;
    })
    .filter((k): k is AgentSpec["knowledge"][number] => k !== null);

  // Workflow: repair types; ensure step ids; derive toolId slugs
  const workflowRaw = Array.isArray(raw.workflow) ? raw.workflow : [];
  spec.workflow = workflowRaw
    .map((s, i): AgentSpec["workflow"][number] | null => {
      if (!s || typeof s !== "object") return null;
      const obj = s as Loose;
      const type = WORKFLOW_STEP_TYPES.includes(str(obj.type) as never)
        ? str(obj.type)
        : str(obj.toolId)
          ? "tool_call"
          : "reasoning";
      const toolRef = str(obj.toolId);
      return {
        id: str(obj.id) || `step_${i + 1}`,
        type,
        name: str(obj.name, `Step ${i + 1}`) || `Step ${i + 1}`,
        description: str(obj.description) || undefined,
        toolId: toolRef ? toSlug(toolRef) : type === "tool_call" ? null : undefined,
      };
    })
    .filter((s): s is AgentSpec["workflow"][number] => s !== null);
  const stepIds = new Set<string>();
  spec.workflow = spec.workflow.map((s, i) => {
    let id = s.id;
    while (stepIds.has(id)) id = `${s.id}_${i}`;
    stepIds.add(id);
    return { ...s, id };
  });

  // Triggers
  const triggersRaw = Array.isArray(raw.triggers) ? raw.triggers : [];
  spec.triggers = triggersRaw
    .map((t): AgentSpec["triggers"][number] | null => {
      if (typeof t === "string") {
        const lower = t.toLowerCase();
        const type = lower.includes("sched")
          ? "schedule"
          : lower.includes("event") || lower.includes("webhook")
            ? "webhook"
            : "manual";
        return { type, config: t };
      }
      if (t && typeof t === "object") {
        const obj = t as Loose;
        return { type: str(obj.type, "manual") || "manual", config: str(obj.config) || undefined };
      }
      return null;
    })
    .filter((t): t is AgentSpec["triggers"][number] => t !== null);
  if (spec.triggers.length === 0) spec.triggers = [{ type: "manual" }];

  // humanApproval: implied when any tool requires approval
  if (!spec.humanApproval && spec.permissions.requiresApproval.length > 0) {
    spec.humanApproval = true;
  }

  return spec;
}
