export interface IntentAnalysis {
  goal: string;
  domain: string;
  tasks: string[];
  requiredCapabilities: string[];
  requiredTools: string[];
  knowledgeRequirements: string[];
  dataRequirements: string[];
  actions: string[];
  triggers: string[];
  outputs: string[];
  risks: string[];
  permissionsRequired: string[];
  missingInformation: string[];
  suggestedName: string;
  suggestedDescription: string;
}

/**
 * Architect feasibility verdict — the Architect's answer to the question "can
 * this deployment actually execute what was asked for?". It is a structured
 * refusal for anything it cannot build, never a substitution of capabilities.
 */
export type ArchitectClassification =
  | "EXECUTABLE"
  | "REQUIRES_CONFIGURATION"
  | "REQUIRES_CAPABILITY"
  | "NOT_AN_AGENT_TASK";

export interface ArchitectFeasibility {
  classification: ArchitectClassification;
  executable: boolean;
  /** The user's request, verbatim. */
  request: string;
  intent: { kind: string; description: string };
  requiredCapabilities: string[];
  availableCapabilities: string[];
  missingCapabilities: string[];
  reason: string;
  nextStep?: string;
}

export interface AgentSpecification {
  id?: string;
  version: number;
  name: string;
  description: string;
  goal: string;
  instructions: string;
  domain: string;
  model: {
    provider: string;
    name: string;
    temperature?: number;
    maxTokens?: number;
  };
  tools: ToolAssignment[];
  knowledge: KnowledgeSource[];
  memory?: {
    type: string;
    description?: string;
  };
  workflow: WorkflowStep[];
  triggers: Trigger[];
  output?: {
    format: string;
    description?: string;
  };
  permissions: {
    mode: string;
    requiresApproval: string[];
  };
  guardrails: string[];
  approvalRules: string[];
  status: "draft" | "validated" | "testing" | "approved" | "deployed";
}

export interface ToolAssignment {
  toolId: string;
  toolName: string;
  enabled: boolean;
}

export interface KnowledgeSource {
  id: string;
  name: string;
  type: string;
  description?: string;
}

export interface WorkflowStep {
  id: string;
  type: string;
  name: string;
  description?: string;
  toolId?: string;
}

export interface Trigger {
  type: string;
  config?: string;
}

export interface ToolDefinition {
  id?: string;
  name: string;
  description: string;
  category: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  permissions: string[];
  riskLevel: "read" | "low" | "medium" | "high" | "critical";
  requiresApproval: boolean;
  enabled: boolean;
  isBuiltin: boolean;
  mockResponse?: unknown;
}

export interface ExecutionRecord {
  id?: string;
  agentId: string;
  input: string;
  status: "pending" | "running" | "awaiting-approval" | "completed" | "failed";
  output?: string;
  error?: string;
  startedAt: number;
  completedAt?: number;
  duration?: number;
  tokenUsage?: {
    prompt: number;
    completion: number;
    total: number;
  };
}

export interface ExecutionStepRecord {
  id?: string;
  executionId: string;
  order: number;
  type: string;
  name: string;
  status: string;
  input?: unknown;
  output?: unknown;
  toolCall?: {
    toolId: string;
    toolName: string;
    input: unknown;
    output: unknown;
  };
  timestamp: number;
  duration?: number;
  requiresApproval: boolean;
  approved?: boolean;
}

export interface ClarifyingQuestion {
  question: string;
  context: string;
  options?: string[];
}
