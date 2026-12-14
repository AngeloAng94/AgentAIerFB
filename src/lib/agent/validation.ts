// ── AgentAIer engine: Validation ─────────────────────────────────────────────
// Deterministic checks on an AgentSpecification. No LLM involved.
// The registry is passed in as plain data so this stays environment-free.
//
// Validation answers, in order:
//   workflow step → referenced tool → tool exists → tool enabled
//                                 → tool configuration valid for the mode
// and reports every failure as a STRUCTURED issue (code + details), so the UI
// never has to guess what actually went wrong.

import type { AgentSpec } from "./spec";
import type { AgentErrorCode } from "./errors";
import { isToolAuthorized } from "./permissions";
import {
  resolveToolDependencies,
  type SpecInput,
  type ToolDependencyResolution,
  type ToolRequirement,
} from "./resolution";

export { isToolAuthorized };

export type ValidationSeverity = "error" | "warning" | "info";

/** Structured context carried by an issue (no free-text parsing needed). */
export interface ValidationIssueDetails {
  /** Registry tool id the issue is about. */
  toolId?: string;
  /** Tool display name. */
  toolName?: string;
  /** Workflow step that depends on the tool. */
  workflowStep?: string;
  /** Machine-readable reason (e.g. "disabled-in-registry"). */
  reason?: string;
  /** What still needs to be configured before the tool can run. */
  requiredConfiguration?: string[];
}

export interface ValidationIssue {
  severity: ValidationSeverity;
  code: string;
  field?: string;
  message: string;
  details?: ValidationIssueDetails;
}

export interface ValidationResult {
  valid: boolean;
  issues: ValidationIssue[];
  /** Non-blocking warnings (e.g. approval required) */
  warnings: ValidationIssue[];
  errors: ValidationIssue[];
  /** Tools the agent needs, with readiness — for the Test Lab panel. */
  requiredTools: ToolRequirement[];
}

export interface ToolRegistryEntry {
  toolId: string;
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  requiresApproval?: boolean;
  /** Registry switch: a disabled tool can never be executed. */
  enabled?: boolean;
  executable?: boolean;
  executor?: string;
  category?: string;
  /** Permission scopes the tool needs (e.g. ["read-only"], ["read-create"]). */
  permissions?: string[];
  /** Configuration still required to run the tool for real (Live Mode). */
  requiresConfiguration?: string[];
  /** Demo payload used by the mock executor in Demo Mode. */
  mockResponse?: unknown;
}

const REQUIRED_STRINGS: Array<{ field: keyof AgentSpec; label: string }> = [
  { field: "name", label: "name" },
  { field: "goal", label: "goal" },
  { field: "instructions", label: "instructions" },
];

export interface ValidateOptions {
  /** Live Mode adds the tool-configuration check; Demo Mode does not. */
  mode?: "demo" | "live";
  /** Pre-computed dependency resolution (avoids resolving twice). */
  resolution?: ToolDependencyResolution;
}

function emptyResult(errors: ValidationIssue[]): ValidationResult {
  return { valid: false, issues: errors, warnings: [], errors, requiredTools: [] };
}

export function validateSpecification(
  spec: Partial<AgentSpec> | SpecInput | null | undefined,
  registry: ToolRegistryEntry[] = [],
  options: ValidateOptions = {},
): ValidationResult {
  const mode = options.mode ?? "demo";
  const warnings: ValidationIssue[] = [];
  const info: ValidationIssue[] = [];
  const errors: ValidationIssue[] = [];

  if (!spec || typeof spec !== "object") {
    return emptyResult([
      { severity: "error", code: "SPEC_MISSING", message: "Agent specification is missing." },
    ]);
  }

  // 0. Tool dependency resolution (workflow step → tool → enabled → configured).
  //    Runs first so tool problems are reported before anything else.
  const resolution =
    options.resolution ?? resolveToolDependencies(spec as SpecInput, { registry, mode });
  for (const issue of resolution.issues) {
    if (issue.severity === "error") errors.push(issue);
    else if (issue.severity === "warning") warnings.push(issue);
    else info.push(issue);
  }
  const resolvedToolIds = new Set(resolution.tools.map((t) => t.toolId.toLowerCase()));

  // 1. Required fields
  for (const { field, label } of REQUIRED_STRINGS) {
    const value = spec[field];
    if (typeof value !== "string" || value.trim() === "") {
      errors.push({
        severity: "error",
        code: "FIELD_REQUIRED",
        field: label,
        message: `Required field "${label}" is missing or empty.`,
      });
    }
  }

  // 2. Model configuration
  const model = spec.model;
  if (!model || typeof model !== "object") {
    errors.push({
      severity: "error",
      code: "MODEL_MISSING",
      field: "model",
      message: "Model configuration is missing.",
    });
  } else {
    if (!model.name || typeof model.name !== "string") {
      errors.push({
        severity: "error",
        code: "MODEL_NAME_REQUIRED",
        field: "model.name",
        message: "Model name is required (e.g. gpt-4o).",
      });
    }
    if (
      model.temperature !== undefined &&
      (typeof model.temperature !== "number" || model.temperature < 0 || model.temperature > 2)
    ) {
      errors.push({
        severity: "error",
        code: "MODEL_TEMPERATURE_RANGE",
        field: "model.temperature",
        message: "Model temperature must be a number between 0 and 2.",
      });
    }
    if (
      model.maxTokens !== undefined &&
      (typeof model.maxTokens !== "number" || model.maxTokens < 1 || model.maxTokens > 200000)
    ) {
      errors.push({
        severity: "error",
        code: "MODEL_MAX_TOKENS_RANGE",
        field: "model.maxTokens",
        message: "Model maxTokens must be a positive number.",
      });
    }
  }

  // 3. Tool-level facts that are not blocking (executability, approval, permissions)
  for (const requirement of resolution.requirements) {
    const match = registry.find((t) => t.toolId === requirement.toolId);
    if (!match) continue;
    if (match.executable === false) {
      warnings.push({
        severity: "warning",
        code: "TOOL_NOT_EXECUTABLE",
        field: "tools",
        message: `Tool "${match.name}" has no real executor wired in this deployment (Demo Mode uses representative data).`,
        details: { toolId: match.toolId, reason: "no-real-executor" },
      });
    }
    if (match.requiresApproval) {
      warnings.push({
        severity: "warning",
        code: "APPROVAL_REQUIRED",
        field: "tools",
        message: `Tool "${match.name}" requires human approval at runtime.`,
        details: { toolId: match.toolId, reason: "approval-required" },
      });
    }
    const decision = isToolAuthorized(spec.permissions?.mode, match.permissions ?? []);
    if (!decision.authorized) {
      warnings.push({
        severity: "warning",
        code: "TOOL_NOT_AUTHORIZED",
        field: "tools",
        message: `Tool "${match.name}": ${decision.reason}. The runtime will refuse to execute it.`,
        details: { toolId: match.toolId, reason: "permission-mode" },
      });
    }
  }

  // 4. Workflow consistency: every step must reference a tool that resolved.
  const workflow = Array.isArray(spec.workflow) ? spec.workflow : [];
  if (workflow.length === 0) {
    warnings.push({
      severity: "warning",
      code: "WORKFLOW_EMPTY",
      field: "workflow",
      message: "Workflow is empty; the runtime will still execute with model-driven steps.",
    });
  }
  for (const step of workflow) {
    if (!step?.id || !step?.name) {
      errors.push({
        severity: "error",
        code: "WORKFLOW_STEP_INVALID",
        field: "workflow",
        message: "A workflow step is missing id or name.",
      });
      continue;
    }
    if (step.type === "tool_call") {
      const ref = (step.toolId || "").trim();
      if (!ref) {
        errors.push({
          severity: "error",
          code: "WORKFLOW_TOOL_REF_MISSING",
          field: "workflow",
          message: `Workflow step "${step.name}" is a tool call but references no tool.`,
          details: { workflowStep: step.name },
        });
      } else if (!resolvedToolIds.has(ref.toLowerCase()) && !resolvedToolIds.has((ref.toLowerCase().replace(/\s+/g, "_")))) {
        // Resolution already reported the structured reason (TOOL_NOT_FOUND /
        // TOOL_NOT_ENABLED / TOOL_NOT_CONFIGURED); this is the workflow-level
        // backstop so the reference can never be silently ignored.
        errors.push({
          severity: "error",
          code: "WORKFLOW_TOOL_REF_INVALID",
          field: "workflow",
          message: `Workflow step "${step.name}" references tool "${ref}" which is not part of the compiled configuration.`,
          details: {
            toolId: ref,
            workflowStep: step.name,
            reason: "unresolved-workflow-reference",
          },
        });
      }
    }
  }

  // 5. Knowledge availability (shape-level)
  const knowledge = Array.isArray(spec.knowledge) ? spec.knowledge : [];
  for (const k of knowledge) {
    if (!k?.id || !k?.name || !k?.type) {
      errors.push({
        severity: "error",
        code: "KNOWLEDGE_ENTRY_INVALID",
        field: "knowledge",
        message: "A knowledge source is missing id, name or type.",
      });
    }
  }

  // 6. Permissions shape
  const mode2 = spec.permissions?.mode;
  const allowedModes = ["read-only", "read-create", "read-modify", "full-access"];
  if (!mode2 || !allowedModes.includes(mode2)) {
    errors.push({
      severity: "error",
      code: "PERMISSION_MODE_INVALID",
      field: "permissions.mode",
      message: `Permission mode "${String(mode2)}" is not one of: ${allowedModes.join(", ")}.`,
    });
  }
  const requiresApproval = Array.isArray(spec.permissions?.requiresApproval)
    ? spec.permissions!.requiresApproval
    : [];
  for (const item of requiresApproval) {
    if (typeof item !== "string" || !item.trim()) {
      errors.push({
        severity: "error",
        code: "PERMISSION_APPROVAL_INVALID",
        field: "permissions.requiresApproval",
        message: "permissions.requiresApproval contains a non-string entry.",
      });
      break;
    }
  }

  // 7. Dangerous actions: mutating permission modes demand approval config
  if ((mode2 === "read-modify" || mode2 === "full-access") && requiresApproval.length === 0) {
    warnings.push({
      severity: "warning",
      code: "DANGEROUS_NO_APPROVAL",
      field: "permissions",
      message: "Mode allows modifying external systems but no approval list is configured.",
    });
  }

  const issues = [...errors, ...resolution.issues.filter((i) => i.severity !== "error"), ...warnings, ...info];
  return { valid: errors.length === 0, issues, warnings, errors, requiredTools: resolution.requirements };
}

export function summarizeValidation(result: ValidationResult): string {
  if (result.valid && result.warnings.length === 0) return "Agent specification is valid.";
  if (result.valid) return `Valid with ${result.warnings.length} warning(s).`;
  return `Invalid: ${result.errors.length} error(s) found.`;
}

/**
 * The runtime error code that best describes why validation failed.
 * Tool dependency failures keep their own code so the UI can never report a
 * tool/spec problem as an LLM problem.
 */
export function dominantErrorCode(issues: ValidationIssue[]): AgentErrorCode {
  const blocking = issues.filter((i) => i.severity === "error");
  const toolIssue = blocking.find((i) =>
    ["TOOL_NOT_FOUND", "TOOL_NOT_ENABLED", "TOOL_NOT_CONFIGURED", "TOOL_NOT_AUTHORIZED"].includes(
      i.code,
    ),
  );
  if (toolIssue) return toolIssue.code as AgentErrorCode;
  return "SPEC_INVALID";
}
