// ── AgentAIer: portable agent package (.agentai) ─────────────────────────────
// Export/import contract. Pure module: no Convex, no I/O, no secrets.
//
// A `.agentai` file is a versioned envelope that carries the agent definition,
// its runtime requirements and its documentation so an agent can leave the
// AgentAIer UI and be reproduced (and validated) elsewhere:
//
//   { "format": "agentai", "formatVersion": "1.0",
//     "manifest": { …manifest.json… },
//     "files": { "agent.json": …, "README.md": …, "config/.env.example": … } }
//
// Secrets are NEVER part of a package: configuration is represented by variable
// NAMES only, and every package is scanned before it is handed out.

import type { AgentSpec } from "./spec";
import type { GeneratedGuide } from "./guide";

export const PACKAGE_FORMAT = "agentai";
export const PACKAGE_FORMAT_VERSION = "1.0";
export const PACKAGE_EXTENSION = ".agentai";
export const RUNTIME_NAME = "agentai-runtime";
export const RUNTIME_CONTRACT_VERSION = "1.0";
/** Version of the AgentAIer runtime the package was produced against. */
export const AGENTAIER_RUNTIME_VERSION = "1.2.0";

// ── Capability + target truth (REAL / PARTIAL / ROADMAP) ─────────────────────

export type CapabilityStatus = "REAL" | "PARTIAL" | "ROADMAP";

export interface CapabilityEntry {
  id: string;
  label: string;
  status: CapabilityStatus;
  note: string;
}

/**
 * What the exported artifact can actually do today. Nothing here may claim more
 * than the deployment really provides.
 */
export const RUNTIME_CAPABILITIES: CapabilityEntry[] = [
  {
    id: "agentai-cloud-deployment",
    label: "Remote deployment on the AgentAIer / Convex runtime",
    status: "REAL",
    note: "Deploy a pinned agent version and invoke it over the authenticated public API (POST /v1/deployments/{id}/run).",
  },
  {
    id: "public-api",
    label: "Authenticated execution API + execution status",
    status: "REAL",
    note: "Deployment-scoped API keys, execution status lookup and execution history pinned to the agent version used.",
  },
  {
    id: "webhook",
    label: "Deployment webhook",
    status: "REAL",
    note: "POST /v1/webhooks/{id} creates an execution through the same runtime; approval gates are preserved.",
  },
  {
    id: "approvals",
    label: "Human approval gates",
    status: "REAL",
    note: "External runs pause at waiting_approval and are decided by the owner in the product.",
  },
  {
    id: "portable-package",
    label: "Portable .agentai package + round-trip import",
    status: "REAL",
    note: "Definition, requirements, environment template and documentation travel together; import re-validates everything.",
  },
  {
    id: "docker-runtime",
    label: "Standalone Docker runtime",
    status: "ROADMAP",
    note: "The runtime contract and packaging foundation exist; no standalone container image is shipped in this milestone.",
  },
  {
    id: "local-runtime",
    label: "Local / desktop runtime (EXE, app, binary)",
    status: "ROADMAP",
    note: "Environment-variable contract defined; no local binary is produced.",
  },
  {
    id: "third-party-cloud-hosting",
    label: "Arbitrary third-party cloud hosting",
    status: "ROADMAP",
    note: "Not implemented. AgentAIer deploys to its own runtime only.",
  },
];

export interface RuntimeTarget {
  id: string;
  label: string;
  status: CapabilityStatus;
  note: string;
}

/**
 * Runtime contract targets. The SAME AgentSpecification is meant to be
 * interpreted by compatible runtimes; only the AgentAIer runtime exists today.
 */
export const RUNTIME_TARGETS: RuntimeTarget[] = [
  {
    id: "agentai-convex",
    label: "AgentAIer Cloud (Convex runtime)",
    status: "REAL",
    note: "Reference implementation. Receives the pinned specification and runs the single AgentAIer runtime loop.",
  },
  {
    id: "docker",
    label: "Docker / VM / Kubernetes",
    status: "PARTIAL",
    note: "The package describes tools, capabilities and environment variables; a container image and operator are not implemented.",
  },
  {
    id: "local",
    label: "Local workstation",
    status: "PARTIAL",
    note: "Definitions and the environment contract can be loaded locally; running the agent locally requires a compatible runtime implementation.",
  },
  {
    id: "on-premise",
    label: "On-premise / private cloud / public cloud",
    status: "ROADMAP",
    note: "Deployment targets are kept independent from the agent definition, so these can be added without changing the format.",
  },
];

// ── Configuration requirements ───────────────────────────────────────────────

export interface ConfigRequirement {
  name: string;
  required: boolean;
  secret: boolean;
  description: string;
  example: string;
  /** Where the operator sets it (AgentAIer UI, runtime environment, …). */
  where: string;
  toolId?: string;
}

/** Deterministic env-var name for a tool's configuration requirement. */
export function toolConfigVarName(toolId: string, requirement: string): string {
  const suffix = requirement
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toUpperCase();
  return `${toolId.replace(/[^a-zA-Z0-9]+/g, "_").toUpperCase()}_${suffix}`;
}

export function configRequirementsFor(input: {
  provider: string;
  model: string;
  hasLlmKey: boolean;
  mode: "demo" | "live";
  tools: Array<{ toolId: string; toolName: string; requiredConfiguration?: string[] }>;
}): ConfigRequirement[] {
  const requirements: ConfigRequirement[] = [
    {
      name: "LLM_API_KEY",
      required: input.mode === "live",
      secret: true,
      description: `Provider credential for ${input.provider} (model ${input.model}).`,
      example: "",
      where: "AgentAIer → Settings → AI Configuration (stored server-side, never exported)",
    },
    {
      name: "LLM_BASE_URL",
      required: false,
      secret: false,
      description: "OpenAI-compatible base URL when a custom provider/gateway is used.",
      example: "https://api.openai.com/v1",
      where: "AgentAIer → Settings → AI Configuration",
    },
    {
      name: "LLM_MODEL",
      required: false,
      secret: false,
      description: "Override the pinned model name.",
      example: input.model,
      where: "AgentAIer → Settings → AI Configuration",
    },
  ];

  for (const tool of input.tools) {
    for (const requirement of tool.requiredConfiguration ?? []) {
      const name = toolConfigVarName(tool.toolId, requirement);
      requirements.push({
        name,
        required: input.mode === "live",
        secret: /key|token|password|secret|credential/i.test(requirement),
        description: `${tool.toolName}: ${requirement}.`,
        example: "",
        where: "Runtime environment of the executing deployment (never inside the package)",
        toolId: tool.toolId,
      });
    }
  }

  return requirements;
}

/** `key=value` template — variable names only, always empty values. */
export function envTemplate(requirements: ConfigRequirement[]): string {
  const lines = requirements.map(
    (r) =>
      `# ${r.description}${r.required ? " (required)" : " (optional)"}\n${r.name}=`,
  );
  return [
    "# AgentAIer configuration template — variable NAMES only.",
    "# Values are never exported, never logged and never stored in the package.",
    "",
    ...lines,
    "",
  ].join("\n");
}

// ── Package shape ────────────────────────────────────────────────────────────

export interface AgentManifest {
  format: string;
  formatVersion: string;
  packageId: string;
  agentId: string;
  agentName: string;
  agentVersion: number;
  agentVersionId?: string;
  requiredRuntime: string;
  requiredRuntimeVersion: string;
  requiredTools: string[];
  requiredCapabilities: string[];
  configurationRequirements: string[];
  environments: string[];
  generatedAt: string;
  source: {
    product: string;
    deploymentId?: string;
    environment?: string;
    endpoint?: string;
  };
  runtimeContract: {
    name: string;
    contractVersion: string;
    targets: RuntimeTarget[];
    capabilities: CapabilityEntry[];
  };
}

export interface AgentPackage {
  format: string;
  formatVersion: string;
  manifest: AgentManifest;
  /** Text files keyed by their path inside the package. */
  files: Record<string, string>;
}

export interface PackageToolRequirement {
  toolId: string;
  toolName: string;
  category?: string;
  status: string;
  autoEnabled?: boolean;
  requiredConfiguration?: string[];
  executable?: boolean;
}

export interface PackageInput {
  spec: AgentSpec | Record<string, unknown>;
  agentId: string;
  agentName: string;
  agentVersion: number;
  agentVersionId?: string;
  tools: PackageToolRequirement[];
  requirements: ConfigRequirement[];
  guide: GeneratedGuide;
  deployment?: {
    deploymentId: string;
    environment: string;
    mode: string;
    status: string;
    endpointPath: string;
  } | null;
  knowledge?: Array<{ id: string; name: string; type: string }>;
  evaluations?: Array<{ name: string; input: string }>;
  generatedAt?: string;
}

function slug(input: string): string {
  return (
    input
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "agent"
  );
}

export function packageFileName(agentName: string, _version: number): string {
  return `${slug(agentName)}.agentai`;
}

export function buildAgentPackage(input: PackageInput): AgentPackage {
  const generatedAt = input.generatedAt ?? new Date().toISOString();
  const spec = input.spec as Record<string, unknown>;
  const permissions = (spec.permissions ?? {}) as {
    mode?: string;
    requiresApproval?: string[];
  };
  const workflow = Array.isArray(spec.workflow) ? (spec.workflow as unknown[]) : [];
  const knowledge = input.knowledge ?? [];

  const manifest: AgentManifest = {
    format: PACKAGE_FORMAT,
    formatVersion: PACKAGE_FORMAT_VERSION,
    packageId: `${slug(input.agentName)}-v${input.agentVersion}`,
    agentId: input.agentId,
    agentName: input.agentName,
    agentVersion: input.agentVersion,
    agentVersionId: input.agentVersionId,
    requiredRuntime: RUNTIME_NAME,
    requiredRuntimeVersion: RUNTIME_CONTRACT_VERSION,
    requiredTools: input.tools.map((t) => t.toolId),
    requiredCapabilities: RUNTIME_CAPABILITIES.filter(
      (c) => c.status !== "ROADMAP",
    ).map((c) => c.id),
    configurationRequirements: input.requirements.map((r) => r.name),
    environments: input.deployment ? [input.deployment.environment] : [],
    generatedAt,
    source: {
      product: `AgentAIer ${AGENTAIER_RUNTIME_VERSION}`,
      deploymentId: input.deployment?.deploymentId,
      environment: input.deployment?.environment,
      endpoint: input.deployment?.endpointPath,
    },
    runtimeContract: {
      name: RUNTIME_NAME,
      contractVersion: RUNTIME_CONTRACT_VERSION,
      targets: RUNTIME_TARGETS,
      capabilities: RUNTIME_CAPABILITIES,
    },
  };

  const files: Record<string, string> = {
    // The manifest is also materialised as a file so an unpacked package has the
    // documented structure (the container's `manifest` field stays authoritative).
    "manifest.json": JSON.stringify(manifest, null, 2),
    "agent.json": JSON.stringify(spec, null, 2),
    "permissions.json": JSON.stringify(
      {
        mode: permissions.mode ?? "read-only",
        requiresApproval: permissions.requiresApproval ?? [],
        guardrails: Array.isArray(spec.guardrails) ? spec.guardrails : [],
        note: "Enforced by the AgentAIer runtime. External runtimes must apply the same rules.",
      },
      null,
      2,
    ),
    "tools.json": JSON.stringify(
      {
        requirements: input.tools,
        note: "Resolved by Tool Dependency Resolution against the Tool Registry. A tool that is not enabled cannot be executed.",
      },
      null,
      2,
    ),
    "metadata.json": JSON.stringify(
      {
        agentId: input.agentId,
        agentName: input.agentName,
        agentVersion: input.agentVersion,
        agentVersionId: input.agentVersionId,
        exportedAt: generatedAt,
        mode: input.deployment?.mode ?? null,
        environment: input.deployment?.environment ?? null,
        runtime: { name: RUNTIME_NAME, version: AGENTAIER_RUNTIME_VERSION },
      },
      null,
      2,
    ),
    "config/.env.example": envTemplate(input.requirements),
    "runtime/contract.json": JSON.stringify(
      {
        name: RUNTIME_NAME,
        contractVersion: RUNTIME_CONTRACT_VERSION,
        requiredRuntimeVersion: RUNTIME_CONTRACT_VERSION,
        specificationVersion: input.agentVersion,
        targets: RUNTIME_TARGETS,
        capabilities: RUNTIME_CAPABILITIES,
        unsupportedDependencies: RUNTIME_TARGETS.filter(
          (t) => t.status !== "REAL",
        ).map((t) => ({ id: t.id, status: t.status, note: t.note })),
      },
      null,
      2,
    ),
    "README.md": input.guide.readme,
    "GUIDE.md": input.guide.markdown,
    "docs/user-guide.md": input.guide.userMarkdown,
    "docs/admin-guide.md": input.guide.adminMarkdown,
    "docs/integration-guide.md": input.guide.developerMarkdown,
    "docs/guide.html": input.guide.html,
  };

  if (workflow.length > 0) {
    files["workflows/workflow.json"] = JSON.stringify({ steps: workflow }, null, 2);
  }
  if (knowledge.length > 0) {
    files["knowledge/knowledge.json"] = JSON.stringify(
      {
        sources: knowledge,
        note: "Knowledge documents themselves are not exported — only the declared sources and their requirements.",
      },
      null,
      2,
    );
  }
  if (input.evaluations && input.evaluations.length > 0) {
    files["evaluation/evaluations.json"] = JSON.stringify(
      { cases: input.evaluations },
      null,
      2,
    );
  }

  return {
    format: PACKAGE_FORMAT,
    formatVersion: PACKAGE_FORMAT_VERSION,
    manifest,
    files,
  };
}

export function serializePackage(pkg: AgentPackage): string {
  return JSON.stringify(pkg, null, 2);
}

// ── Secret scanning ──────────────────────────────────────────────────────────

const SECRET_PATTERNS: Array<{ id: string; pattern: RegExp }> = [
  { id: "openai-style-key", pattern: /sk-[A-Za-z0-9_-]{16,}/ },
  { id: "jwt", pattern: /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/ },
  { id: "pem-private-key", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { id: "bearer-value", pattern: /Bearer\s+[A-Za-z0-9._-]{20,}/ },
  {
    id: "assigned-credential",
    pattern:
      /(api[_-]?key|apikey|token|secret|password|passwd|credential)\s*[:=]\s*["']?[A-Za-z0-9+/_-]{12,}/i,
  },
];

/** Non-secret env assignments (`NAME=`) are fine; assignments with values are not. */
export function findSecretsInText(text: string): string[] {
  const hits: string[] = [];
  for (const { id, pattern } of SECRET_PATTERNS) {
    if (pattern.test(text)) hits.push(id);
  }
  return hits;
}

/** Scan every file (and the manifest) of a package. Returns violation labels. */
export function scanPackageForSecrets(pkg: AgentPackage): string[] {
  const violations = new Set<string>();
  for (const [path, content] of Object.entries(pkg.files)) {
    for (const hit of findSecretsInText(content)) violations.add(`${path}:${hit}`);
  }
  const manifestHit = findSecretsInText(JSON.stringify(pkg.manifest));
  for (const hit of manifestHit) violations.add(`manifest.json:${hit}`);
  for (const violation of violationsFromRequirements(pkg)) violations.add(violation);
  return [...violations];
}

/** Every `NAME=` line in the env template must be empty. */
function violationsFromRequirements(pkg: AgentPackage): string[] {
  const template = pkg.files["config/.env.example"];
  if (!template) return [];
  const offenders: string[] = [];
  for (const line of template.split("\n")) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (match && match[2].trim() !== "") offenders.push(`config/.env.example:${match[1]}`);
  }
  return offenders;
}

/** Guard used before a package is handed to the caller. */
export function assertPackageIsSecretFree(pkg: AgentPackage): void {
  const violations = scanPackageForSecrets(pkg);
  if (violations.length > 0) {
    throw new Error(
      `EXPORT_SECRET_DETECTED:The package was blocked because it contained secret material (${violations.join(", ")}).`,
    );
  }
}

// ── Parsing + import validation ──────────────────────────────────────────────

export interface PackageCheck {
  id: string;
  label: string;
  status: "ok" | "warning" | "error";
  detail?: string;
}

export interface ImportValidation {
  valid: boolean;
  checks: PackageCheck[];
  errors: string[];
  warnings: string[];
  errorCode?: string;
}

export type ParseResult =
  | { ok: true; pkg: AgentPackage; checks: PackageCheck[] }
  | { ok: false; code: string; message: string; checks: PackageCheck[] };

const REQUIRED_FILES = ["agent.json", "permissions.json", "tools.json", "README.md", "GUIDE.md"];

export function parseAgentPackage(text: string): ParseResult {
  const checks: PackageCheck[] = [];
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return {
      ok: false,
      code: "PACKAGE_INVALID",
      message: "The file is not a valid .agentai package (invalid JSON).",
      checks: [
        { id: "parse", label: "Package readable", status: "error", detail: "Invalid JSON" },
      ],
    };
  }

  const pkg = raw as Partial<AgentPackage>;
  if (!pkg || typeof pkg !== "object") {
    return {
      ok: false,
      code: "PACKAGE_INVALID",
      message: "The file is not a valid .agentai package.",
      checks: [{ id: "shape", label: "Package structure", status: "error" }],
    };
  }

  if (pkg.format !== PACKAGE_FORMAT) {
    checks.push({
      id: "format",
      label: "Manifest format",
      status: "error",
      detail: `Expected "${PACKAGE_FORMAT}", found "${String(pkg.format)}"`,
    });
    return {
      ok: false,
      code: "PACKAGE_FORMAT_UNSUPPORTED",
      message: `Unsupported package format "${String(pkg.format)}".`,
      checks,
    };
  }
  checks.push({ id: "format", label: "Manifest format", status: "ok", detail: PACKAGE_FORMAT });

  if (!pkg.manifest || typeof pkg.manifest !== "object") {
    checks.push({ id: "manifest", label: "Manifest present", status: "error" });
    return {
      ok: false,
      code: "PACKAGE_MANIFEST_MISSING",
      message: "The package has no manifest.",
      checks,
    };
  }
  checks.push({ id: "manifest", label: "Manifest present", status: "ok" });

  if (pkg.formatVersion !== PACKAGE_FORMAT_VERSION) {
    checks.push({
      id: "formatVersion",
      label: "Format version supported",
      status: "error",
      detail: `Package ${String(pkg.formatVersion)} — this runtime supports ${PACKAGE_FORMAT_VERSION}`,
    });
    return {
      ok: false,
      code: "PACKAGE_VERSION_UNSUPPORTED",
      message: `Package format version ${String(pkg.formatVersion)} is not supported.`,
      checks,
    };
  }
  checks.push({
    id: "formatVersion",
    label: "Format version supported",
    status: "ok",
    detail: PACKAGE_FORMAT_VERSION,
  });

  const files = (pkg.files ?? {}) as Record<string, string>;
  const missing = REQUIRED_FILES.filter((f) => typeof files[f] !== "string");
  checks.push({
    id: "files",
    label: "Required files",
    status: missing.length === 0 ? "ok" : "error",
    detail: missing.length === 0 ? Object.keys(files).length + " files" : `Missing: ${missing.join(", ")}`,
  });
  if (missing.length > 0) {
    return {
      ok: false,
      code: "PACKAGE_INCOMPLETE",
      message: `The package is incomplete (missing ${missing.join(", ")}).`,
      checks,
    };
  }

  return { ok: true, pkg: pkg as AgentPackage, checks };
}

export interface ValidatePackageOptions {
  /** Tool ids available in the importing deployment's Tool Registry. */
  registryToolIds: string[];
  /** Values that must never appear in a package (e.g. the importer's own key). */
  forbiddenValues?: string[];
}

/**
 * Full dry-run validation of a package against a registry:
 * manifest → format → specification → required tools → capabilities →
 * configuration requirements → secrets.
 */
export function validateAgentPackage(
  pkg: AgentPackage,
  options: ValidatePackageOptions,
): ImportValidation {
  const checks: PackageCheck[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];

  const { manifest, files } = pkg;

  checks.push({
    id: "manifest",
    label: "Manifest valid",
    status: "ok",
    detail: `${manifest.agentName} v${manifest.agentVersion} (${manifest.packageId})`,
  });

  checks.push({
    id: "format",
    label: "Format supported",
    status: manifest.format === PACKAGE_FORMAT ? "ok" : "error",
    detail: `${manifest.format} ${manifest.formatVersion}`,
  });
  if (manifest.format !== PACKAGE_FORMAT) errors.push("Unsupported package format.");

  if (manifest.requiredRuntime !== RUNTIME_NAME) {
    errors.push(`Package requires runtime "${manifest.requiredRuntime}".`);
    checks.push({
      id: "runtime",
      label: "Runtime",
      status: "error",
      detail: `Requires ${manifest.requiredRuntime} — this is ${RUNTIME_NAME}`,
    });
  } else {
    checks.push({
      id: "runtime",
      label: "Runtime",
      status: "ok",
      detail: `${manifest.requiredRuntime} ${manifest.requiredRuntimeVersion}`,
    });
  }

  // ── Specification ──
  let spec: Record<string, unknown> | null = null;
  try {
    spec = JSON.parse(files["agent.json"]) as Record<string, unknown>;
  } catch {
    spec = null;
  }
  const specProblems: string[] = [];
  if (!spec || typeof spec !== "object") specProblems.push("agent.json is unreadable");
  else {
    for (const field of ["name", "goal", "instructions", "permissions"]) {
      if (!spec[field]) specProblems.push(`missing "${field}"`);
    }
    const mode = (spec.permissions as { mode?: string } | undefined)?.mode;
    if (mode && !["read-only", "read-create", "read-modify", "full-access"].includes(mode)) {
      specProblems.push(`invalid permission mode "${mode}"`);
    }
  }
  checks.push({
    id: "specification",
    label: "Specification valid",
    status: specProblems.length === 0 ? "ok" : "error",
    detail: specProblems.length === 0 ? `"${String(spec?.name ?? "")}"` : specProblems.join(", "),
  });
  if (specProblems.length > 0) errors.push(`Specification invalid: ${specProblems.join(", ")}.`);

  // ── Required tools ──
  const requiredTools = (manifest.requiredTools ?? []) as string[];
  const registrySet = new Set(options.registryToolIds.map((t) => t.toLowerCase()));
  const missingTools = requiredTools.filter((t) => !registrySet.has(t.toLowerCase()));
  checks.push({
    id: "tools",
    label: "Required tools available",
    status: missingTools.length === 0 ? "ok" : "error",
    detail:
      missingTools.length === 0
        ? requiredTools.join(", ") || "none"
        : `Unavailable in this deployment: ${missingTools.join(", ")}`,
  });
  if (missingTools.length > 0) {
    errors.push(`TOOL_NOT_FOUND:${missingTools.join(", ")}`);
  }

  // ── Capabilities ──
  const requiredCapabilities = (manifest.requiredCapabilities ?? []) as string[];
  const knownCapabilities = new Set(RUNTIME_CAPABILITIES.map((c) => c.id));
  const unknownCapabilities = requiredCapabilities.filter((c) => !knownCapabilities.has(c));
  const roadmapCapabilities = requiredCapabilities.filter(
    (c) => RUNTIME_CAPABILITIES.find((k) => k.id === c)?.status === "ROADMAP",
  );
  checks.push({
    id: "capabilities",
    label: "Required capabilities supported",
    status: unknownCapabilities.length > 0 || roadmapCapabilities.length > 0 ? "error" : "ok",
    detail:
      unknownCapabilities.length > 0
        ? `Unknown: ${unknownCapabilities.join(", ")}`
        : roadmapCapabilities.length > 0
          ? `Not implemented yet: ${roadmapCapabilities.join(", ")}`
          : requiredCapabilities.join(", ") || "none",
  });
  if (unknownCapabilities.length > 0) {
    errors.push(`PACKAGE_CAPABILITY_UNSUPPORTED:${unknownCapabilities.join(", ")}`);
  }
  if (roadmapCapabilities.length > 0) {
    errors.push(`PACKAGE_CAPABILITY_UNSUPPORTED:${roadmapCapabilities.join(", ")}`);
  }

  // ── Configuration requirements ──
  const requirements = (manifest.configurationRequirements ?? []) as string[];
  const template = files["config/.env.example"] ?? "";
  const declared = new Set(
    template
      .split("\n")
      .map((line) => /^([A-Z0-9_]+)=/.exec(line.trim())?.[1])
      .filter((v): v is string => !!v),
  );
  const undeclared = requirements.filter((r) => !declared.has(r));
  const needsAttention: string[] = [];
  if (requirements.some((r) => /API_KEY|TOKEN|SECRET|PASSWORD/i.test(r))) {
    needsAttention.push("credential");
  }
  checks.push({
    id: "configuration",
    label: "Configuration requirements",
    status: undeclared.length === 0 ? (needsAttention.length > 0 ? "warning" : "ok") : "error",
    detail:
      undeclared.length > 0
        ? `Not present in the env template: ${undeclared.join(", ")}`
        : requirements.length > 0
          ? `${requirements.join(", ")} — provide values in the runtime environment`
          : "none",
  });
  if (undeclared.length > 0) errors.push(`PACKAGE_CONFIG_TEMPLATE_INCOMPLETE:${undeclared.join(", ")}`);
  if (needsAttention.length > 0) {
    warnings.push("Credentials must be provided by the operator — never inside the package.");
  }

  // ── Secrets ──
  const secretViolations = scanPackageForSecrets(pkg);
  const forbidden = (options.forbiddenValues ?? []).filter((v) => v && v.length >= 8);
  const leakedForbidden = forbidden.filter((value) =>
    Object.values(files).some((content) => content.includes(value)),
  );
  checks.push({
    id: "secrets",
    label: "No secrets detected",
    status: secretViolations.length === 0 && leakedForbidden.length === 0 ? "ok" : "error",
    detail:
      secretViolations.length === 0 && leakedForbidden.length === 0
        ? "Only variable names are present"
        : `Detected: ${[...secretViolations, ...leakedForbidden.map(() => "known-secret-value")].join(", ")}`,
  });
  if (secretViolations.length > 0 || leakedForbidden.length > 0) {
    errors.push("PACKAGE_SECRET_DETECTED:the package contains secret material.");
  }

  return {
    valid: errors.length === 0,
    checks,
    errors,
    warnings,
    errorCode: errors.length > 0 ? errors[0].split(":")[0] : undefined,
  };
}
