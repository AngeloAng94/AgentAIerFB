// ── AgentAIer engine: canonical AgentSpecification schema ────────────────────
// Pure, UI-independent contract shared by Architect, Validation, Compiler,
// Runtime, persistence and tests. Plain TypeScript so it runs everywhere.

export interface AgentSpecModel {
  provider: string;
  name: string;
  temperature?: number;
  maxTokens?: number;
}

export interface AgentSpecTool {
  toolId: string;
  toolName: string;
  enabled: boolean;
  /** Tool-level parameters the architect filled from user intent */
  config?: Record<string, unknown>;
}

export interface AgentSpecKnowledge {
  id: string;
  name: string;
  type: string;
  description?: string;
}

export interface AgentSpecWorkflowStep {
  id: string;
  type: string;
  name: string;
  description?: string;
  toolId?: string | null;
}

export interface AgentSpecTrigger {
  type: string; // manual | schedule | webhook
  config?: string;
}

export interface AgentSpec {
  id?: string;
  name: string;
  description: string;
  goal: string;
  role: string;
  instructions: string;
  model: AgentSpecModel;
  tools: AgentSpecTool[];
  knowledge: AgentSpecKnowledge[];
  workflow: AgentSpecWorkflowStep[];
  permissions: {
    mode: "read-only" | "read-create" | "read-modify" | "full-access";
    requiresApproval: string[];
  };
  guardrails: string[];
  memory: {
    type: "short-term" | "long-term" | "none";
    description?: string;
  };
  triggers: AgentSpecTrigger[];
  output: {
    format: string;
    description?: string;
  };
  humanApproval: boolean;
  metadata: {
    domain?: string;
    createdAt?: string;
    generator?: "architect-llm" | "architect-demo";
  };
  version: number;
  status: "draft" | "validated" | "testing" | "approved" | "deployed";
}

export const PERMISSION_MODES = [
  "read-only",
  "read-create",
  "read-modify",
  "full-access",
] as const;

export const WORKFLOW_STEP_TYPES = [
  "input",
  "reasoning",
  "tool_call",
  "approval",
  "output",
] as const;

export const KNOWLEDGE_TYPES = ["document", "url", "database", "api"] as const;

export function emptySpec(): AgentSpec {
  return {
    name: "",
    description: "",
    goal: "",
    role: "assistant",
    instructions: "",
    model: { provider: "openai", name: "gpt-4o", temperature: 0.3, maxTokens: 4096 },
    tools: [],
    knowledge: [],
    workflow: [],
    permissions: { mode: "read-only", requiresApproval: [] },
    guardrails: [],
    memory: { type: "none" },
    triggers: [{ type: "manual" }],
    output: { format: "text" },
    humanApproval: false,
    metadata: {},
    version: 1,
    status: "draft",
  };
}
