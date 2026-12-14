// ── AgentAIer: agent lifecycle status helpers (shared UI + tests) ────────────
//
// The legitimate status union, mirrored from the backend validator
// (`src/convex/schema.ts` → `agentStatusValidator`). The UI uses these helpers
// so a status transition can never be driven by an arbitrary string, and so
// "Ready" is only ever derived from a REAL successful validation.

import type { ValidationIssue } from "./validation";

/** The only statuses an agent may hold. */
export const AGENT_STATUSES = ["draft", "validated", "testing", "approved", "deployed"] as const;

export type AgentStatus = (typeof AGENT_STATUSES)[number];

/** True when `value` is one of the legitimate statuses. */
export function isAgentStatus(value: unknown): value is AgentStatus {
  return typeof value === "string" && (AGENT_STATUSES as readonly string[]).includes(value);
}

/**
 * The shape `architect.validateAndCompile` returns (the fields this helper
 * needs). Kept structural so the UI can pass the action's real result without a
 * cast.
 */
export interface ValidationOutcomeLike {
  ok?: boolean;
  validation?: {
    valid?: boolean;
    issues?: ValidationIssue[];
    warnings?: ValidationIssue[];
    errors?: ValidationIssue[];
  };
  errors?: string[];
  errorCode?: string | null;
}

/**
 * May the agent be marked `validated`/`ready`?
 *
 * True only when the REAL validation ran and succeeded: the specification is
 * structurally valid, the compiler produced a configuration, and there are no
 * error strings. A failed or partial validation must never mark an agent ready.
 */
export function validationAllowsReady(outcome: ValidationOutcomeLike | null | undefined): boolean {
  if (!outcome) return false;
  const structurallyValid = outcome.validation?.valid === true;
  const compiled = outcome.ok === true;
  const hasErrors = Array.isArray(outcome.errors) && outcome.errors.length > 0;
  const hasErrorIssues =
    Array.isArray(outcome.validation?.errors) && (outcome.validation?.errors?.length ?? 0) > 0;
  return structurallyValid && compiled && !hasErrors && !hasErrorIssues;
}

/**
 * May the agent be marked `deployed`?
 * Only when a REAL deployment is active — "Live" is derived, never claimed.
 */
export function canMarkDeployed(activeDeploymentCount: number): boolean {
  return activeDeploymentCount > 0;
}
