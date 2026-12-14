// ── AgentAIer engine: Tool Dependency Resolution ─────────────────────────────
// The stage between Specification and Compiler.
//
//   Architect → Specification → Validation → Dependency Resolution
//             → Compiler → Runtime
//
// Every tool an agent needs is resolved against the Tool Registry here:
//   • a registry tool that needs no further configuration is enabled
//     automatically in the compiled agent;
//   • a tool the registry does not know yields a structured TOOL_NOT_FOUND;
//   • a tool disabled in the registry yields TOOL_NOT_ENABLED;
//   • a tool that still needs configuration for the requested mode yields
//     TOOL_NOT_CONFIGURED with its `requiredConfiguration` list.
//
// The result is an executable tool set: the compiler can never emit a runtime
// configuration whose workflow references a tool that is not available.

import type { AgentSpec, AgentSpecTool } from "./spec";
import type { ToolRegistryEntry, ValidationIssue } from "./validation";

/** Specification input: the canonical shape plus the legacy `toolIds` list. */
export type SpecInput = Partial<AgentSpec> & {
  /** Agent documents persist the tool ids separately from `tools`. */
  toolIds?: string[];
  /** Nested canonical specification, when an agent document carries one. */
  specification?: Record<string, unknown> | null;
};

export type ToolRequirementStatus =
  | "ready"
  | "not-found"
  | "not-enabled"
  | "not-configured";

export interface ToolRequirement {
  /** Canonical registry tool id when resolved, otherwise the requested id. */
  toolId: string;
  toolName: string;
  status: ToolRequirementStatus;
  /** Workflow steps that depend on this tool (empty when only declared). */
  workflowSteps: string[];
  /** Human-readable reason for a non-ready status. */
  reason: string;
  /** What still has to be configured before the tool can run (live mode). */
  requiredConfiguration: string[];
  /** How the tool entered the compiled configuration. */
  resolvedBy: "declared" | "auto";
  /** Registry entry metadata (present once resolved). */
  executor?: string;
  executable?: boolean;
  /** True when this tool stops the agent from running at all. */
  blocking: boolean;
}

export interface ToolDependencyResolution {
  /** Canonical tool assignment for the compiled agent (auto-enabled included). */
  tools: AgentSpecTool[];
  /** One entry per tool the agent needs, with its readiness. */
  requirements: ToolRequirement[];
  /** Tools enabled automatically because the workflow required them. */
  autoEnabled: string[];
  /** Blocking requirements (the agent cannot run while any of these exist). */
  missing: ToolRequirement[];
  /** Non-ready tools the UI lists in the "Required tools" panel. */
  issues: ValidationIssue[];
  ok: boolean;
}

export interface ResolveOptions {
  registry: ToolRegistryEntry[];
  /** Demo Mode tolerates tools without real executors; Live Mode does not. */
  mode: "demo" | "live";
}

/** "AWS Cost Explorer" → "aws_cost_explorer" (same rule the registry uses). */
export function slugify(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

/** Display name fallback for an id with no registry entry. */
export function humanizeToolId(toolId: string): string {
  return toolId
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
}

/**
 * Resolve an id or a display name against the registry.
 * Matching is case-insensitive and slug-tolerant ("Web Search" = "web_search").
 */
export function findRegistryTool(
  registry: ToolRegistryEntry[],
  ref: string,
): ToolRegistryEntry | undefined {
  const needle = ref.trim().toLowerCase();
  if (!needle) return undefined;
  const slug = slugify(ref);
  return (
    registry.find((t) => t.toolId.toLowerCase() === needle) ??
    registry.find((t) => slugify(t.toolId) === slug) ??
    registry.find((t) => t.name.toLowerCase() === needle) ??
    registry.find((t) => slugify(t.name) === slug)
  );
}

/**
 * Build a compilable specification input from any persisted agent shape.
 *
 * Agent documents created by the UI historically carried the tool assignment
 * in `toolIds` (and the canonical specification was not always stored), which
 * is exactly the divergence that produced the SPEC_INVALID test-lab failure.
 * This normalizes the document so the pipeline always receives tools.
 */
export function toSpecificationInput(doc: Record<string, unknown>): SpecInput {
  const embedded = (doc.specification ?? null) as Record<string, unknown> | null;
  const hasEmbeddedSpec =
    !!embedded &&
    (Array.isArray(embedded.tools) || Array.isArray(embedded.workflow) || Array.isArray(embedded.knowledge));
  const source: Record<string, unknown> = hasEmbeddedSpec ? { ...doc, ...embedded } : doc;

  const toolIds = Array.isArray(source.toolIds)
    ? source.toolIds.filter((id): id is string => typeof id === "string" && id.trim() !== "")
    : [];

  const declared: AgentSpecTool[] = [];
  const rawTools = Array.isArray(source.tools) ? source.tools : [];
  for (const entry of rawTools) {
    if (typeof entry === "string") {
      declared.push({ toolId: slugify(entry), toolName: entry, enabled: true });
      continue;
    }
    if (entry && typeof entry === "object") {
      const obj = entry as Record<string, unknown>;
      const toolName = typeof obj.toolName === "string" ? obj.toolName : "";
      const toolId =
        typeof obj.toolId === "string" && obj.toolId.trim() !== "" ? obj.toolId : slugify(toolName);
      if (!toolId) continue;
      declared.push({
        toolId: slugify(toolId) || toolId,
        toolName: toolName || humanizeToolId(toolId),
        enabled: obj.enabled !== false,
        config: (obj.config as Record<string, unknown>) || undefined,
      });
    }
  }

  // `toolIds` is the authoritative assignment for agent documents without a
  // canonical `tools` array — materialize it instead of losing the dependency.
  if (declared.length === 0 && toolIds.length > 0) {
    for (const id of toolIds) {
      declared.push({ toolId: slugify(id) || id, toolName: humanizeToolId(id), enabled: true });
    }
  }

  return {
    ...(source as Partial<AgentSpec>),
    tools: declared,
    toolIds,
  } as SpecInput;
}

interface Draft {
  key: string;
  requestedId: string;
  match?: ToolRegistryEntry;
  declaredEnabled: boolean;
  declaredName: string;
  config?: Record<string, unknown>;
  workflowSteps: string[];
  /** True when the specification declared the tool; false when auto-added. */
  declared: boolean;
}

/** Workflow steps that carry a tool reference (any step type). */
function workflowToolRefs(spec: SpecInput): Array<{ ref: string; stepName: string }> {
  const workflow = Array.isArray(spec.workflow) ? spec.workflow : [];
  const refs: Array<{ ref: string; stepName: string }> = [];
  for (const step of workflow) {
    const ref = typeof step?.toolId === "string" ? step.toolId.trim() : "";
    if (!ref) continue;
    refs.push({ ref, stepName: step?.name || step?.id || ref });
  }
  return refs;
}

// ── Architect output repair: references the registry does not know ────────────
//
// The Architect's model emits `tools[]` and workflow `toolId`s from the AVAILABLE
// TOOLS list, but a prompt instruction is not enforcement. A model can — and did
// (a real "Document Analysis Assistant" specification referenced a
// `document_analysis` tool that exists in no registry) — reference a tool that
// does not exist.
//
// Nothing downstream can undo that: Validation, Dependency Resolution, Readiness
// and the Runtime all run AFTER the agent is persisted, so they can only REPORT
// the mismatch (structured TOOL_NOT_FOUND, "Agent cannot run yet"), never prevent
// it. This repair runs where the specification is generated, so the specification
// the client persists is always compilable.
//
// Every unresolvable reference is REMOVED — never replaced by another tool, and
// never invented into the registry — and reported to the caller, which is what
// keeps intent preservation honest: the capability the deployment lacks is told
// to the user, not silently substituted.
//
// Knowledge sources are untouched: they are not tools (the runtime retrieves and
// injects them), so a model that models document retrieval as a tool simply
// loses that invented reference.

export interface DroppedToolReference {
  /** The reference exactly as the model generated it. */
  toolId: string;
  /** Display name the model used (humanized reference when it gave none). */
  toolName: string;
  /** Workflow steps that referenced it (empty when it was only declared). */
  workflowSteps: string[];
}

export interface ToolReferenceCleanup {
  /** The specification with every unresolvable tool reference removed. */
  spec: AgentSpec;
  /** What was removed, so the caller reports it instead of substituting. */
  dropped: DroppedToolReference[];
}

/**
 * Remove from a generated specification every tool reference no registry entry
 * can satisfy (declared `tools[]` AND workflow-step `toolId`s).
 *
 * A `tool_call` step that loses its reference is downgraded to a `reasoning`
 * step, so the result is a valid specification rather than one that fails
 * validation with WORKFLOW_TOOL_REF_MISSING.
 */
export function dropUnresolvedToolReferences(
  spec: AgentSpec,
  registry: ToolRegistryEntry[],
): ToolReferenceCleanup {
  const dropped = new Map<string, DroppedToolReference>();
  const record = (ref: string, declaredName: string, stepName?: string) => {
    const key = slugify(ref) || ref;
    const entry = dropped.get(key) ?? {
      toolId: ref,
      toolName: declaredName.trim() || humanizeToolId(ref),
      workflowSteps: [] as string[],
    };
    if (stepName && !entry.workflowSteps.includes(stepName)) entry.workflowSteps.push(stepName);
    dropped.set(key, entry);
  };

  const tools: AgentSpecTool[] = [];
  for (const tool of Array.isArray(spec.tools) ? spec.tools : []) {
    if (findRegistryTool(registry, tool.toolId)) {
      tools.push(tool);
      continue;
    }
    record(tool.toolId, tool.toolName ?? "");
  }

  const workflow = (Array.isArray(spec.workflow) ? spec.workflow : []).map((step) => {
    const ref = typeof step.toolId === "string" ? step.toolId.trim() : "";
    if (!ref || findRegistryTool(registry, ref)) return step;
    record(ref, "", step.name);
    // Strip the reference entirely (no `toolId: undefined` key survives) and stop
    // calling the step a tool call, since there is no tool to call.
    const { toolId: _dropped, ...rest } = step;
    return { ...rest, type: step.type === "tool_call" ? "reasoning" : step.type };
  });

  return { spec: { ...spec, tools, workflow }, dropped: [...dropped.values()] };
}

/**
 * Resolve every tool dependency of a specification against the Tool Registry.
 * Deterministic: no LLM, no network, no ordering surprises.
 */
export function resolveToolDependencies(
  spec: SpecInput | null | undefined,
  options: ResolveOptions,
): ToolDependencyResolution {
  const registry = options.registry ?? [];
  const issues: ValidationIssue[] = [];
  const drafts = new Map<string, Draft>();
  const order: string[] = [];

  if (!spec || typeof spec !== "object") {
    return { tools: [], requirements: [], autoEnabled: [], missing: [], issues, ok: true };
  }

  const declaredTools = Array.isArray(spec.tools) ? spec.tools : [];
  for (const declared of declaredTools) {
    const ref = (declared?.toolId || "").trim();
    if (!ref) {
      issues.push({
        severity: "error",
        code: "TOOL_ID_MISSING",
        field: "tools",
        message: "A tool entry is missing its toolId.",
      });
      continue;
    }
    const match = findRegistryTool(registry, ref);
    const key = match ? match.toolId : slugify(ref) || ref;
    if (!drafts.has(key)) {
      drafts.set(key, {
        key,
        requestedId: ref,
        match,
        declaredEnabled: declared.enabled !== false,
        declaredName: declared.toolName || match?.name || humanizeToolId(ref),
        config: declared.config,
        workflowSteps: [],
        declared: true,
      });
      order.push(key);
    }
  }

  for (const { ref, stepName } of workflowToolRefs(spec)) {
    const match = findRegistryTool(registry, ref);
    const key = match ? match.toolId : slugify(ref) || ref;
    const existing = drafts.get(key);
    if (existing) {
      if (!existing.workflowSteps.includes(stepName)) existing.workflowSteps.push(stepName);
      continue;
    }
    drafts.set(key, {
      key,
      requestedId: ref,
      match,
      // A workflow dependency is a hard requirement: it is enabled below.
      declaredEnabled: true,
      declaredName: match?.name || humanizeToolId(ref),
      workflowSteps: [stepName],
      declared: false,
    });
    order.push(key);
  }

  const tools: AgentSpecTool[] = [];
  const requirements: ToolRequirement[] = [];
  const autoEnabled: string[] = [];

  for (const key of order) {
    const draft = drafts.get(key)!;
    const step = draft.workflowSteps[0];

    if (!draft.match) {
      const message = step
        ? `Workflow step "${step}" references tool "${draft.requestedId}" which does not exist in the tool registry.`
        : `Tool "${draft.declaredName}" (${draft.requestedId}) does not exist in the tool registry.`;
      issues.push({
        severity: "error",
        code: "TOOL_NOT_FOUND",
        field: step ? "workflow" : "tools",
        message,
        details: {
          toolId: draft.requestedId,
          workflowStep: step,
          reason: "not-in-registry",
          requiredConfiguration: [],
        },
      });
      requirements.push({
        toolId: draft.requestedId,
        toolName: draft.declaredName,
        status: "not-found",
        workflowSteps: draft.workflowSteps,
        reason: "This tool does not exist in the tool registry.",
        requiredConfiguration: [],
        resolvedBy: step ? "auto" : "declared",
        blocking: true,
      });
      continue;
    }

    const match = draft.match;
    const registryEnabled = match.enabled !== false;
    const requiredConfiguration =
      options.mode === "live" ? (match.requiresConfiguration ?? []) : [];

    // Dependency resolution: the workflow requires it, so it is enabled unless
    // the registry itself refuses the tool (registry-disabled is blocking).
    const enabled = registryEnabled && (draft.declaredEnabled || draft.workflowSteps.length > 0);

    if (enabled && !draft.declared) {
      autoEnabled.push(match.toolId);
      issues.push({
        severity: "warning",
        code: "TOOL_AUTO_ENABLED",
        field: "workflow",
        message: `Workflow step "${step}" requires tool "${match.name}": it was added to this agent's configuration automatically.`,
        details: { toolId: match.toolId, workflowStep: step, reason: "auto-enabled" },
      });
    } else if (enabled && !draft.declaredEnabled) {
      autoEnabled.push(match.toolId);
      issues.push({
        severity: "warning",
        code: "TOOL_AUTO_ENABLED",
        field: "tools",
        message: `Tool "${match.name}" was disabled in the specification but workflow step "${step}" requires it: it was enabled automatically.`,
        details: { toolId: match.toolId, workflowStep: step, reason: "auto-enabled" },
      });
    } else if (!draft.declaredEnabled) {
      issues.push({
        severity: "info",
        code: "TOOL_DISABLED",
        field: "tools",
        message: `Tool "${match.name}" is assigned but disabled.`,
        details: { toolId: match.toolId, reason: "disabled" },
      });
    }

    if (enabled) {
      tools.push({
        toolId: match.toolId,
        toolName: match.name || draft.declaredName,
        enabled: true,
        config: draft.config,
      });
    }

    let status: ToolRequirementStatus = "ready";
    let reason = "Available and enabled.";

    if (!registryEnabled) {
      status = "not-enabled";
      reason = "This tool is disabled in the tool registry.";
      issues.push({
        severity: "error",
        code: "TOOL_NOT_ENABLED",
        field: draft.workflowSteps.length > 0 ? "workflow" : "tools",
        message: step
          ? `Workflow step "${step}" references tool "${match.name}" which is disabled in the tool registry.`
          : `Tool "${match.name}" is disabled in the tool registry.`,
        details: { toolId: match.toolId, workflowStep: step, reason: "disabled-in-registry" },
      });
    } else if (requiredConfiguration.length > 0) {
      status = "not-configured";
      reason = `Live Mode needs configuration: ${requiredConfiguration.join(", ")}. Demo Mode runs it with representative data.`;
    } else if (step) {
      reason = `Used by workflow step "${step}".`;
    }

    requirements.push({
      toolId: match.toolId,
      toolName: match.name || draft.declaredName,
      status,
      workflowSteps: draft.workflowSteps,
      reason,
      requiredConfiguration,
      resolvedBy: draft.declared ? "declared" : "auto",
      executor: match.executor,
      executable: match.executable === true,
      // not-found / not-enabled always block; configuration gaps are decided
      // below (they block only when nothing the run needs can execute).
      blocking: status !== "ready" && status !== "not-configured",
    });
  }

  // A missing configuration is only fatal when NO tool the workflow needs can
  // run in this mode: otherwise the run proceeds and the unconfigured step
  // fails explicitly on its own (never silently).
  const workflowRequirements = requirements.filter((r) => r.workflowSteps.length > 0);
  const runnableWorkflowTools = workflowRequirements.filter((r) => r.status === "ready");
  const nothingRunnable = workflowRequirements.length > 0 && runnableWorkflowTools.length === 0;

  for (const requirement of requirements) {
    if (requirement.status !== "not-configured") continue;
    requirement.blocking = nothingRunnable;
    const step = requirement.workflowSteps[0];
    const configList = requirement.requiredConfiguration.join(", ");
    const scope = step
      ? `Workflow step "${step}" uses tool "${requirement.toolName}"`
      : `Tool "${requirement.toolName}"`;
    issues.push({
      severity: requirement.blocking ? "error" : "warning",
      code: "TOOL_NOT_CONFIGURED",
      field: step ? "workflow" : "tools",
      message: requirement.blocking
        ? `${scope}, which requires configuration for Live Mode (${configList}) and no other required tool can run in Live Mode. Configure it in the tool registry, or run this agent in Demo Mode.`
        : `${scope}, which requires configuration for Live Mode (${configList}). Configure it before relying on that step; Demo Mode runs it with representative data.`,
      details: {
        toolId: requirement.toolId,
        workflowStep: step,
        reason: "requires-configuration",
        requiredConfiguration: requirement.requiredConfiguration,
      },
    });
  }

  const missing = requirements.filter((r) => r.blocking);
  return {
    tools,
    requirements,
    autoEnabled,
    missing,
    issues,
    ok: missing.length === 0,
  };
}
