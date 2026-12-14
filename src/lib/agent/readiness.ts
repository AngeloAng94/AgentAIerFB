// ── AgentAIer: agent readiness / onboarding ──────────────────────────────────
// Pure evaluation of everything an agent needs before it can be executed or
// deployed. Used by the onboarding panel and by the Agent Guide, so the UI and
// the documentation can never disagree about what is still missing.
//
// The system must never claim "Agent Ready" while a mandatory dependency is
// missing: `ready` is derived from the mandatory checks only.

export type ReadinessStatus = "ok" | "warning" | "missing" | "todo";

export interface ReadinessCheck {
  id: string;
  label: string;
  status: ReadinessStatus;
  mandatory: boolean;
  detail?: string;
}

export interface ReadinessReport {
  ready: boolean;
  checks: ReadinessCheck[];
  /** Mandatory checks that are not satisfied (why the agent cannot run). */
  blockers: string[];
  summary: string;
}

export interface ReadinessToolRequirement {
  toolId: string;
  toolName: string;
  status: string;
  autoEnabled?: boolean;
  requiredConfiguration?: string[];
}

export interface ReadinessInput {
  agentName: string;
  version: number;
  mode: "demo" | "live";
  /** Outcome of the SAME pipeline the runtime uses (compile). */
  compiled: {
    ok: boolean;
    errorCode?: string | null;
    requiredTools: ReadinessToolRequirement[];
  };
  hasLlmKey: boolean;
  knowledgeSources: number;
  indexedDocuments?: number;
  approvalRuleCount: number;
  runCount: number;
  deployment?: { status: string; environment: string; version: number } | null;
}

export function buildReadiness(input: ReadinessInput): ReadinessReport {
  const checks: ReadinessCheck[] = [];

  checks.push({
    id: "version",
    label: "Agent version",
    status: input.version > 0 ? "ok" : "missing",
    mandatory: true,
    detail: `v${input.version}`,
  });

  const blockingIssues = input.compiled.requiredTools.filter(
    (t) => t.status === "not-found" || t.status === "not-enabled",
  );
  checks.push({
    id: "runtime",
    label: "Runtime configuration (Specification → Validation → Compiler)",
    status: input.compiled.ok ? "ok" : "missing",
    mandatory: true,
    detail: input.compiled.ok
      ? "Compiled successfully by the AgentAIer runtime"
      : `Not executable: ${input.compiled.errorCode ?? "SPEC_INVALID"}`,
  });

  checks.push({
    id: "tools",
    label: "Required tools",
    status:
      blockingIssues.length > 0 ? "missing" : input.compiled.requiredTools.length > 0 ? "ok" : "warning",
    mandatory: blockingIssues.length > 0,
    detail:
      blockingIssues.length > 0
        ? `Unavailable: ${blockingIssues.map((t) => `${t.toolName} (${t.status})`).join(", ")}`
        : input.compiled.requiredTools.length > 0
          ? input.compiled.requiredTools
              .map(
                (t) =>
                  `${t.toolName}${t.autoEnabled ? " (auto-enabled)" : ""}`,
              )
              .join(", ")
          : "No tools required",
  });

  const unconfiguredTools = input.compiled.requiredTools.filter(
    (t) => (t.requiredConfiguration?.length ?? 0) > 0,
  );
  const needsLlm = input.mode === "live";
  checks.push({
    id: "llm",
    label: "LLM credentials",
    status: needsLlm ? (input.hasLlmKey ? "ok" : "missing") : "ok",
    mandatory: needsLlm,
    detail: needsLlm
      ? input.hasLlmKey
        ? "Live Mode credentials configured"
        : "Live Mode selected but no provider key is configured"
      : "Demo Mode — no provider key required",
  });

  if (unconfiguredTools.length > 0) {
    checks.push({
      id: "toolConfiguration",
      label: "Tool configuration",
      status: "missing",
      mandatory: input.mode === "live",
      detail: unconfiguredTools
        .map(
          (t) =>
            `${t.toolName}: ${(t.requiredConfiguration ?? []).join(", ") || "live credentials"}`,
        )
        .join("; "),
    });
  }

  checks.push({
    id: "permissions",
    label: "Permissions",
    status: "ok",
    mandatory: false,
    detail:
      input.approvalRuleCount > 0
        ? `${input.approvalRuleCount} approval rule(s) — human sign-off at the gate`
        : "No approval rules (runtime still enforces tool-level approval flags)",
  });

  checks.push({
    id: "knowledge",
    label: "Knowledge configuration",
    status:
      input.knowledgeSources === 0
        ? "warning"
        : (input.indexedDocuments ?? 0) > 0
          ? "ok"
          : "warning",
    mandatory: false,
    detail:
      input.knowledgeSources === 0
        ? "No knowledge sources declared"
        : (input.indexedDocuments ?? 0) > 0
          ? `${input.indexedDocuments} document(s) indexed for retrieval`
          : `${input.knowledgeSources} source(s) declared, no documents uploaded yet`,
  });

  checks.push({
    id: "firstRun",
    label: "First test",
    status: input.runCount > 0 ? "ok" : "todo",
    mandatory: false,
    detail: input.runCount > 0 ? `${input.runCount} execution(s) recorded` : "Run the agent in the Test Lab",
  });

  checks.push({
    id: "deployment",
    label: "Deployment",
    status: input.deployment ? (input.deployment.status === "deployed" ? "ok" : "warning") : "todo",
    mandatory: false,
    detail: input.deployment
      ? `${input.deployment.environment} → v${input.deployment.version} (${input.deployment.status})`
      : "Not deployed yet",
  });

  const blockers = checks
    .filter((c) => c.mandatory && c.status === "missing")
    .map((c) => c.label);

  return {
    ready: blockers.length === 0,
    checks,
    blockers,
    summary: blockers.length === 0 ? "Agent Ready" : `Agent cannot run yet: ${blockers.join(", ")}`,
  };
}
