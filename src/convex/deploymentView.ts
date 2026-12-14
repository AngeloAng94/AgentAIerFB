import type { QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { compileSpecification, type CompileResult } from "../lib/agent/compiler";
import { toSpecificationInput } from "../lib/agent/resolution";
import { buildReadiness, type ReadinessReport } from "../lib/agent/readiness";
import { generateAgentGuide, type GeneratedGuide } from "../lib/agent/guide";
import {
  AGENTAIER_RUNTIME_VERSION,
  configRequirementsFor,
  type ConfigRequirement,
  type PackageToolRequirement,
} from "../lib/agent/portable";
import { loadLlmConfigFor, loadRegistryFor } from "./deploymentContext";
import type { ToolRegistryEntry } from "../lib/agent/validation";

/**
 * Pinned-version view — the single assembly point for everything the deployment
 * layer shows or exports about an agent version.
 *
 * The pipeline is the SAME one the runtime runs (Specification → Validation →
 * Dependency Resolution → Compiler), so a deployment can never be declared
 * executable while the runtime would refuse it.
 */

export interface PinnedVersionView {
  agent: Doc<"agents">;
  version: number;
  versionId: Id<"agentVersions"> | null;
  specification: Record<string, unknown>;
  registry: ToolRegistryEntry[];
  mode: "demo" | "live";
  compiled: CompileResult;
  toolRequirements: PackageToolRequirement[];
  requirements: ConfigRequirement[];
  readiness: ReadinessReport;
  hasLlmKey: boolean;
  /** Runs recorded for this agent (drives the "first test" readiness step). */
  runCount: number;
  indexedDocuments: number;
}

export interface DeploymentRef {
  deploymentId: string;
  environment: string;
  status: string;
  mode: string;
  agentVersion: number;
  endpointPath: string;
  webhookPath: string;
}

export function siteBaseUrl(): string {
  return (process.env.CONVEX_SITE_URL ?? "").replace(/\/$/, "");
}

function toPackageRequirements(compiled: CompileResult): PackageToolRequirement[] {
  return compiled.requiredTools.map((t) => ({
    toolId: t.toolId,
    toolName: t.toolName,
    category: t.executor,
    status: t.status,
    autoEnabled: t.resolvedBy === "auto",
    requiredConfiguration: t.requiredConfiguration,
    executable: t.executable === true,
  }));
}

/** Compile the PINNED version snapshot (never "whatever the agent points at"). */
export async function loadPinnedVersion(
  ctx: QueryCtx,
  input: {
    userId: string;
    agent: Doc<"agents">;
    version?: number;
    modeOverride?: "demo" | "live";
  },
): Promise<PinnedVersionView> {
  const targetVersion = input.version ?? input.agent.version ?? 1;

  const versions = await ctx.db
    .query("agentVersions")
    .withIndex("by_agent", (q) => q.eq("agentId", input.agent._id))
    .collect();
  const pinned = versions.find((row) => row.version === targetVersion) ?? null;
  if (!pinned && targetVersion !== (input.agent.version ?? 1)) {
    throw new Error(`VERSION_NOT_FOUND:Agent version ${targetVersion} does not exist.`);
  }

  const specification = ((pinned?.specification ?? input.agent.specification) ?? {}) as Record<
    string,
    unknown
  >;

  const registry = await loadRegistryFor(ctx);
  const llm = await loadLlmConfigFor(ctx, input.userId);
  const mode: "demo" | "live" = input.modeOverride ?? llm.configuredMode;

  const compiled = compileSpecification(
    toSpecificationInput({
      ...(input.agent as unknown as Record<string, unknown>),
      specification,
      version: targetVersion,
    }),
    { registry, liveMode: mode === "live" },
  );

  const toolRequirements = toPackageRequirements(compiled);
  const requirements = configRequirementsFor({
    provider: compiled.config?.model.provider ?? "openai",
    model: compiled.config?.model.name ?? "gpt-4o",
    hasLlmKey: llm.hasApiKey,
    mode,
    tools: toolRequirements,
  });

  const executions = await ctx.db
    .query("executions")
    .withIndex("by_agent", (q) => q.eq("agentId", input.agent._id))
    .collect();
  const knowledgeDocuments = await ctx.db
    .query("knowledgeDocuments")
    .withIndex("by_agent", (q) => q.eq("agentId", input.agent._id))
    .collect();

  const readiness = buildReadiness({
    agentName: input.agent.name,
    version: targetVersion,
    mode,
    compiled: {
      ok: compiled.ok,
      errorCode: compiled.errorCode ?? null,
      requiredTools: compiled.requiredTools.map((t) => ({
        toolId: t.toolId,
        toolName: t.toolName,
        status: t.status,
        autoEnabled: t.resolvedBy === "auto",
        requiredConfiguration: t.requiredConfiguration,
      })),
    },
    hasLlmKey: llm.hasApiKey,
    knowledgeSources: (specification.knowledge as unknown[] | undefined)?.length ?? 0,
    indexedDocuments: knowledgeDocuments.length,
    approvalRuleCount: compiled.config?.permissions.requiresApproval.length ?? 0,
    runCount: executions.length,
    deployment: null,
  });

  return {
    agent: input.agent,
    version: targetVersion,
    versionId: pinned?._id ?? null,
    specification,
    registry,
    mode,
    compiled,
    toolRequirements,
    requirements,
    readiness,
    hasLlmKey: llm.hasApiKey,
    runCount: executions.length,
    indexedDocuments: knowledgeDocuments.length,
  };
}

/** Documentation for a pinned version (+ its deployment, when there is one). */
export function guideForView(
  view: PinnedVersionView,
  input: {
    deployment?: DeploymentRef | null;
    baseUrl?: string;
    generatedAt?: string;
  } = {},
): GeneratedGuide {
  const spec = view.specification;
  const config = view.compiled.config;
  const deployment = input.deployment ?? null;

  const readiness = buildReadiness({
    agentName: view.agent.name,
    version: view.version,
    mode: view.mode,
    compiled: {
      ok: view.compiled.ok,
      errorCode: view.compiled.errorCode ?? null,
      requiredTools: view.compiled.requiredTools.map((t) => ({
        toolId: t.toolId,
        toolName: t.toolName,
        status: t.status,
        autoEnabled: t.resolvedBy === "auto",
        requiredConfiguration: t.requiredConfiguration,
      })),
    },
    hasLlmKey: view.hasLlmKey,
    knowledgeSources: Array.isArray(spec.knowledge) ? spec.knowledge.length : 0,
    indexedDocuments: view.indexedDocuments,
    approvalRuleCount: config?.permissions.requiresApproval.length ?? 0,
    runCount: view.runCount,
    deployment: deployment
      ? {
          status: deployment.status,
          environment: deployment.environment,
          version: deployment.agentVersion,
        }
      : null,
  });

  return generateAgentGuide({
    agentName: String(spec.name ?? view.agent.name),
    version: view.version,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    goal: String(spec.goal ?? view.agent.goal),
    role: String(spec.role ?? "assistant"),
    instructions: String(spec.instructions ?? ""),
    domain: typeof spec.domain === "string" ? spec.domain : undefined,
    model: config?.model ?? { provider: "openai", name: "gpt-4o", temperature: 0.3, maxTokens: 4096 },
    tools: (config?.tools ?? []).map((t) => ({
      toolId: t.toolId,
      toolName: t.name,
      description: t.description,
      executable: t.executable,
      requiresApproval: t.requiresApproval,
      requiresConfiguration: t.requiresConfiguration,
    })),
    workflow: (config?.workflow ?? []).map((s) => ({
      name: s.name,
      type: s.type,
      description: s.description,
      toolId: s.toolId,
    })),
    knowledge: (config?.knowledge ?? []).map((k) => ({ name: k.name, type: k.type })),
    permissions: config?.permissions ?? { mode: "read-only", requiresApproval: [] },
    guardrails: config?.guardrails ?? [],
    output: config?.output ?? { format: "text" },
    triggers: Array.isArray(spec.triggers)
      ? (spec.triggers as Array<{ type: string; config?: string }>)
      : [],
    readiness,
    requirements: view.requirements,
    deployment,
    baseUrl: input.baseUrl ?? siteBaseUrl(),
  });
}

export const DEPLOYMENT_RUNTIME_VERSION = AGENTAIER_RUNTIME_VERSION;
