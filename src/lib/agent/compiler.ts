// ── AgentAIer engine: Compiler ───────────────────────────────────────────────
// AgentSpecification → validated, EXECUTABLE runtime configuration.
//
//   Architect → Specification → Validation → Dependency Resolution
//             → Compiler → Runtime
//
// The compiler resolves every tool dependency against the registry BEFORE
// binding tools, so it can never emit a configuration whose workflow points at
// a tool that is missing, disabled or unconfigurable. It does NOT execute
// anything — execution belongs to the runtime.

import type { AgentSpec } from "./spec";
import type { AgentErrorCode } from "./errors";
import {
  dominantErrorCode,
  isToolAuthorized,
  validateSpecification,
  type ToolRegistryEntry,
  type ValidationResult,
} from "./validation";
import {
  resolveToolDependencies,
  type SpecInput,
  type ToolDependencyResolution,
  type ToolRequirement,
} from "./resolution";

export type { ToolRequirement };

export interface RuntimeToolBinding {
  toolId: string;
  name: string;
  description: string;
  executor: string; // executor identifier in the tool registry
  executable: boolean;
  requiresApproval: boolean;
  timeoutMs: number;
  maxRetries: number;
  inputSchema: Record<string, unknown>;
  mockResponse?: unknown;
  config?: Record<string, unknown>;
  /** Permission scopes declared by the tool definition. */
  permissions: string[];
  /** Permission decision: false ⇒ the runtime refuses to execute this tool. */
  authorized: boolean;
  authorizationReason?: string;
  /** Configuration still required for a real (Live Mode) run. */
  requiresConfiguration: string[];
}

export interface RuntimeConfig {
  specVersion: number;
  model: {
    provider: string;
    name: string;
    temperature: number;
    maxTokens: number;
  };
  role: string;
  instructions: string;
  guardrails: string[];
  tools: RuntimeToolBinding[];
  knowledge: Array<{
    id: string;
    name: string;
    type: string;
    retrievable: boolean;
    description?: string;
  }>;
  workflow: Array<{
    id: string;
    type: string;
    name: string;
    description?: string;
    toolId?: string | null;
  }>;
  permissions: {
    mode: "read-only" | "read-create" | "read-modify" | "full-access";
    requiresApproval: string[];
  };
  humanApproval: boolean;
  memory: {
    type: "short-term" | "long-term" | "none";
    description?: string;
  };
  output: { format: string; description?: string };
  limits: {
    maxIterations: number;
    stepTimeoutMs: number;
  };
  mode: "demo" | "live";
  /** Outcome of dependency resolution (auto-enabled tools + requirements). */
  toolResolution: {
    autoEnabled: string[];
    requirements: ToolRequirement[];
  };
}

export interface CompileResult {
  ok: boolean;
  config: RuntimeConfig | null;
  validation: ValidationResult;
  /** Human-readable compilation errors (empty when ok) */
  errors: string[];
  /** Tool requirements with readiness (drives the "Configure tools" UX). */
  requiredTools: ToolRequirement[];
  /** Dependency resolution outcome. */
  resolution: ToolDependencyResolution;
  /** Specific runtime error code for the failure (SPEC_INVALID, TOOL_…). */
  errorCode?: AgentErrorCode;
}

export interface CompileOptions {
  registry: ToolRegistryEntry[];
  /** Whether a live LLM is configured; drives executable flags in live mode */
  liveMode: boolean;
  maxIterations?: number;
  stepTimeoutMs?: number;
}

export const DEFAULT_MAX_ITERATIONS = 12;
export const DEFAULT_STEP_TIMEOUT_MS = 60_000;

export function compileSpecification(
  spec: Partial<AgentSpec> | SpecInput | null | undefined,
  options: CompileOptions,
): CompileResult {
  const mode: "demo" | "live" = options.liveMode ? "live" : "demo";

  // ── Dependency resolution: every tool the agent needs is resolved here ──
  const resolution = resolveToolDependencies(spec, { registry: options.registry, mode });

  if (!spec || typeof spec !== "object") {
    const validation = validateSpecification(
      spec as unknown as Partial<AgentSpec>,
      options.registry,
      { mode, resolution },
    );
    return {
      ok: false,
      config: null,
      validation,
      errors: validation.errors.map((e) => e.message),
      requiredTools: resolution.requirements,
      resolution,
      errorCode: "SPEC_INVALID",
    };
  }

  // Validate the RESOLVED specification: the tools the workflow requires are
  // part of it, so a workflow reference can only fail for a real reason.
  const resolvedSpec = { ...spec, tools: resolution.tools } as Partial<AgentSpec>;
  const validation = validateSpecification(resolvedSpec, options.registry, { mode, resolution });

  if (!validation.valid) {
    return {
      ok: false,
      config: null,
      validation,
      errors: validation.errors.map((e) => e.message),
      requiredTools: resolution.requirements,
      resolution,
      errorCode: dominantErrorCode(validation.errors),
    };
  }

  const regById = new Map(options.registry.map((t) => [t.toolId.toLowerCase(), t]));

  // Bind the resolved tool set (resolution guarantees a registry match).
  const tools: RuntimeToolBinding[] = [];
  for (const tool of resolution.tools) {
    if (tool.enabled === false) continue;
    const match = regById.get(tool.toolId.toLowerCase());
    if (!match) continue; // resolution already reported TOOL_NOT_FOUND
    const decision = isToolAuthorized(spec.permissions?.mode, match.permissions ?? []);
    tools.push({
      toolId: match.toolId,
      name: match.name,
      description: match.description || "",
      executor: match.executor || (options.liveMode ? "http" : "mock"),
      executable: match.executable === true,
      requiresApproval: match.requiresApproval === true,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      maxRetries: 1,
      inputSchema: match.inputSchema || {},
      mockResponse: match.mockResponse,
      config: tool.config,
      permissions: match.permissions ?? [],
      authorized: decision.authorized,
      authorizationReason: decision.reason,
      requiresConfiguration: mode === "live" ? (match.requiresConfiguration ?? []) : [],
    });
  }

  const knowledge = (Array.isArray(spec.knowledge) ? spec.knowledge : []).map((k) => ({
    id: k.id,
    name: k.name,
    type: k.type,
    retrievable: k.type === "document" || k.type === "url",
    description: k.description,
  }));

  const config: RuntimeConfig = {
    specVersion: spec.version ?? 1,
    model: {
      provider: spec.model?.provider || "openai",
      name: spec.model?.name || "gpt-4o",
      temperature: typeof spec.model?.temperature === "number" ? spec.model.temperature : 0.3,
      maxTokens: typeof spec.model?.maxTokens === "number" ? spec.model.maxTokens : 4096,
    },
    role: spec.role || "assistant",
    instructions: spec.instructions || "",
    guardrails: spec.guardrails || [],
    tools,
    knowledge,
    workflow: (Array.isArray(spec.workflow) ? spec.workflow : []).map((s) => ({
      id: s.id,
      type: s.type,
      name: s.name,
      description: s.description,
      toolId: s.toolId ?? null,
    })),
    permissions: {
      mode: spec.permissions?.mode || "read-only",
      requiresApproval: spec.permissions?.requiresApproval || [],
    },
    humanApproval: spec.humanApproval === true,
    memory: spec.memory?.type
      ? { type: spec.memory.type, description: spec.memory.description }
      : { type: "none" },
    output: {
      format: spec.output?.format || "text",
      description: spec.output?.description,
    },
    limits: {
      maxIterations: options.maxIterations ?? DEFAULT_MAX_ITERATIONS,
      stepTimeoutMs: options.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS,
    },
    mode,
    toolResolution: {
      autoEnabled: resolution.autoEnabled,
      requirements: resolution.requirements,
    },
  };

  return {
    ok: true,
    config,
    validation,
    errors: [],
    requiredTools: resolution.requirements,
    resolution,
  };
}
