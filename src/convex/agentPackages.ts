import { v } from "convex/values";
import { action, internalQuery, query } from "./_generated/server";
import { api, internal } from "./_generated/api";
import { getAuthUserId } from "@convex-dev/auth/server";
import { requireUserId } from "./authz";
import { loadRegistryFor, registryToolIds } from "./deploymentContext";
import { guideForView, loadPinnedVersion } from "./deploymentView";
import {
  assertPackageIsSecretFree,
  buildAgentPackage,
  packageFileName,
  parseAgentPackage,
  serializePackage,
  validateAgentPackage,
  PACKAGE_FORMAT_VERSION,
  type AgentPackage,
  type ConfigRequirement,
  type PackageCheck,
  type PackageToolRequirement,
} from "../lib/agent/portable";
import type { GeneratedGuide } from "../lib/agent/guide";
import type { ReadinessReport } from "../lib/agent/readiness";
import type { Doc, Id } from "./_generated/dataModel";

/**
 * Export / import of portable `.agentai` packages.
 *
 * Export is built from the REAL pinned version (specification + resolved tool
 * requirements + generated guide, all derived from the same compile pipeline the
 * runtime uses) and is blocked if any secret is detected.
 *
 * Import is a dry run first, then a real import that creates a NEW agent through
 * the same `agents.create` path (new identity + v1 snapshot) — an existing agent
 * is never overwritten, and secrets are never copied.
 */

interface Assembly {
  agentId: Id<"agents">;
  agentName: string;
  version: number;
  versionId: Id<"agentVersions"> | null;
  specification: Record<string, unknown>;
  tools: PackageToolRequirement[];
  requirements: ConfigRequirement[];
  readiness: ReadinessReport;
  knowledge: Array<{ id: string; name: string; type: string }>;
  evaluations: Array<{ name: string; input: string }>;
  guide: GeneratedGuide;
  deployment: {
    deploymentId: Id<"deployments">;
    environment: string;
    mode: "demo" | "live";
    status: string;
    endpointPath: string;
  } | null;
}

function deploymentRef(deployment: Doc<"deployments"> | null) {
  if (!deployment) return null;
  return {
    deploymentId: String(deployment._id),
    environment: deployment.environment,
    status: deployment.status,
    mode: deployment.mode,
    agentVersion: deployment.agentVersion,
    endpointPath: deployment.endpointPath,
    webhookPath: deployment.webhookPath,
  };
}

/** Assemble everything a package needs from the pinned version (db read). */
export const assemble = internalQuery({
  args: {
    userId: v.string(),
    agentId: v.id("agents"),
    version: v.optional(v.number()),
    deploymentId: v.optional(v.id("deployments")),
  },
  handler: async (ctx, args): Promise<Assembly | null> => {
    const agent = await ctx.db.get(args.agentId);
    if (!agent || agent.userId !== args.userId) return null;

    const deployment = args.deploymentId ? await ctx.db.get(args.deploymentId) : null;
    if (deployment && (deployment.userId !== args.userId || deployment.agentId !== args.agentId)) {
      return null;
    }

    const version = args.version ?? deployment?.agentVersion ?? agent.version ?? 1;
    const view = await loadPinnedVersion(ctx, {
      userId: args.userId,
      agent,
      version,
      ...(deployment ? { modeOverride: deployment.mode } : {}),
    });
    const guide = guideForView(view, { deployment: deploymentRef(deployment) });

    const evaluations = await ctx.db
      .query("evaluations")
      .withIndex("by_agent", (q) => q.eq("agentId", args.agentId))
      .collect();

    const rawKnowledge = Array.isArray(view.specification.knowledge)
      ? (view.specification.knowledge as Array<{ id?: string; name?: string; type?: string }>)
      : [];

    return {
      agentId: args.agentId,
      agentName: String(view.specification.name ?? agent.name),
      version,
      versionId: view.versionId,
      specification: view.specification,
      tools: view.toolRequirements,
      requirements: view.requirements,
      readiness: view.readiness,
      knowledge: rawKnowledge.map((k) => ({
        id: String(k.id ?? ""),
        name: String(k.name ?? ""),
        type: String(k.type ?? ""),
      })),
      evaluations: evaluations.map((e) => ({ name: e.name, input: e.input })),
      guide,
      deployment: deployment
        ? {
            deploymentId: deployment._id,
            environment: deployment.environment,
            mode: deployment.mode,
            status: deployment.status,
            endpointPath: deployment.endpointPath,
          }
        : null,
    };
  },
});

function packageFromAssembly(assembly: Assembly): AgentPackage {
  return buildAgentPackage({
    spec: assembly.specification,
    agentId: String(assembly.agentId),
    agentName: assembly.agentName,
    agentVersion: assembly.version,
    agentVersionId: assembly.versionId ? String(assembly.versionId) : undefined,
    tools: assembly.tools,
    requirements: assembly.requirements,
    guide: assembly.guide,
    deployment: assembly.deployment
      ? {
          deploymentId: String(assembly.deployment.deploymentId),
          environment: assembly.deployment.environment,
          mode: assembly.deployment.mode,
          status: assembly.deployment.status,
          endpointPath: assembly.deployment.endpointPath,
        }
      : null,
    knowledge: assembly.knowledge,
    evaluations: assembly.evaluations,
  });
}

/** What will be exported: a REAL build, with the file contents summarised. */
export const preview = query({
  args: {
    agentId: v.id("agents"),
    version: v.optional(v.number()),
    deploymentId: v.optional(v.id("deployments")),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const agent = await ctx.db.get(args.agentId);
    if (!agent || agent.userId !== String(userId)) return null;

    const deployment = args.deploymentId ? await ctx.db.get(args.deploymentId) : null;
    if (deployment && deployment.userId !== String(userId)) return null;

    const view = await loadPinnedVersion(ctx, {
      userId: String(userId),
      agent,
      version: args.version ?? deployment?.agentVersion,
      ...(deployment ? { modeOverride: deployment.mode } : {}),
    });
    const guide = guideForView(view, { deployment: deploymentRef(deployment) });

    const pkg = buildAgentPackage({
      spec: view.specification,
      agentId: String(agent._id),
      agentName: String(view.specification.name ?? agent.name),
      agentVersion: view.version,
      agentVersionId: view.versionId ? String(view.versionId) : undefined,
      tools: view.toolRequirements,
      requirements: view.requirements,
      guide,
      deployment: deployment
        ? {
            deploymentId: String(deployment._id),
            environment: deployment.environment,
            mode: deployment.mode,
            status: deployment.status,
            endpointPath: deployment.endpointPath,
          }
        : null,
    });

    return {
      fileName: packageFileName(String(view.specification.name ?? agent.name), view.version),
      formatVersion: pkg.formatVersion,
      manifest: pkg.manifest,
      files: Object.entries(pkg.files).map(([path, content]) => ({
        path,
        bytes: content.length,
      })),
      requirements: view.requirements,
      readiness: view.readiness,
      tools: view.toolRequirements,
      version: view.version,
      mode: view.mode,
      endpointPath: deployment?.endpointPath ?? null,
    };
  },
});

/** Build the real package (contents included) for download. */
export interface BuiltPackage {
  fileName: string;
  formatVersion: string;
  content: string;
  manifest: AgentPackage["manifest"];
  files: string[];
  version: number;
  secretFree: boolean;
}

export const build = action({
  args: {
    agentId: v.id("agents"),
    version: v.optional(v.number()),
    deploymentId: v.optional(v.id("deployments")),
  },
  handler: async (ctx, args): Promise<BuiltPackage> => {
    const userId = await requireUserId(ctx);
    const assembly: Assembly | null = await ctx.runQuery(internal.agentPackages.assemble, {
      userId: String(userId),
      agentId: args.agentId,
      version: args.version,
      deploymentId: args.deploymentId,
    });
    if (!assembly) throw new Error("NOT_FOUND:Agent not found.");

    const pkg = packageFromAssembly(assembly);
    // A package is never handed out if it contains secret material.
    assertPackageIsSecretFree(pkg);

    return {
      fileName: packageFileName(assembly.agentName, assembly.version),
      formatVersion: PACKAGE_FORMAT_VERSION,
      content: serializePackage(pkg),
      manifest: pkg.manifest,
      files: Object.keys(pkg.files),
      version: assembly.version,
      secretFree: true,
    };
  },
});

/** Dry run: validate an uploaded package without touching the database. */
export interface ImportReport {
  valid: boolean;
  checks: PackageCheck[];
  errors: string[];
  warnings: string[];
  errorCode: string | null;
  manifest: AgentPackage["manifest"] | null;
}

export const dryRun = action({
  args: { content: v.string() },
  handler: async (ctx, args): Promise<ImportReport> => {
    const userId = await requireUserId(ctx);
    const parsed = parseAgentPackage(args.content);
    if (!parsed.ok) {
      return {
        valid: false,
        checks: parsed.checks,
        errors: [parsed.message],
        warnings: [] as string[],
        errorCode: parsed.code,
        manifest: null,
      };
    }

    const registry = await ctx.runQuery(internal.agentPackages.registry, {});
    const validation = validateAgentPackage(parsed.pkg, {
      registryToolIds: registry.toolIds,
      forbiddenValues: await ctx.runQuery(internal.agentPackages.ownerSecretValues, {
        userId: String(userId),
      }),
    });

    return {
      valid: validation.valid,
      checks: [...parsed.checks, ...validation.checks],
      errors: validation.errors,
      warnings: validation.warnings,
      errorCode: validation.errorCode ?? null,
      manifest: parsed.pkg.manifest,
    };
  },
});

/** Import: create a NEW agent (+ v1 snapshot) from a validated package. */
export interface ImportedAgent {
  agentId: Id<"agents">;
  agentName: string;
  version: number;
  renamed: boolean;
  packageId: string;
  sourceVersion: number;
  requiredTools: string[];
  warnings: string[];
  checks: PackageCheck[];
}

export const importAgent = action({
  args: { content: v.string(), name: v.optional(v.string()) },
  handler: async (ctx, args): Promise<ImportedAgent> => {
    const userId = await requireUserId(ctx);
    const parsed = parseAgentPackage(args.content);
    if (!parsed.ok) {
      throw new Error(`${parsed.code}:${parsed.message}`);
    }

    const registry = await ctx.runQuery(internal.agentPackages.registry, {});
    const validation = validateAgentPackage(parsed.pkg, {
      registryToolIds: registry.toolIds,
    });
    if (!validation.valid) {
      throw new Error(
        `${validation.errorCode ?? "PACKAGE_INVALID"}:${validation.errors.join(" ")}`,
      );
    }

    const spec = JSON.parse(parsed.pkg.files["agent.json"]) as Record<string, unknown>;
    const permissions = (spec.permissions ?? {}) as {
      mode?: string;
      requiresApproval?: string[];
    };
    const tools = Array.isArray(spec.tools)
      ? (spec.tools as Array<{ toolId: string; toolName?: string }>)
      : [];
    const knowledge = Array.isArray(spec.knowledge)
      ? (spec.knowledge as Array<{ id: string; name: string; type: string; description?: string }>)
      : [];
    const workflow = Array.isArray(spec.workflow)
      ? (spec.workflow as Array<{
          id: string;
          type: string;
          name: string;
          description?: string;
          toolId?: string;
        }>)
      : [];
    const triggers = Array.isArray(spec.triggers)
      ? (spec.triggers as Array<{ type: string; config?: string }>)
      : [{ type: "manual" }];

    // Never overwrite an existing agent: the import always gets a new identity.
    const desiredName = args.name?.trim() || String(spec.name ?? "Imported Agent");
    const owned = await ctx.runQuery(internal.agentPackages.existingAgentNames, {
      userId: String(userId),
    });
    const clash = owned.names.includes(desiredName);
    const finalName = clash ? `${desiredName} (imported ${parsed.pkg.manifest.agentVersion})` : desiredName;

    const agentId: Id<"agents"> = await ctx.runMutation(api.agents.create, {
      name: finalName,
      description: String(spec.description ?? ""),
      goal: String(spec.goal ?? ""),
      role: spec.role ? String(spec.role) : undefined,
      instructions: spec.instructions ? String(spec.instructions) : undefined,
      domain: typeof spec.domain === "string" ? spec.domain : undefined,
      specification: { ...spec, name: finalName },
      model: (spec.model as never) ?? undefined,
      toolIds: tools.map((t) => t.toolId),
      knowledge: knowledge.map((k) => ({
        id: k.id,
        name: k.name,
        type: k.type,
        description: k.description,
      })),
      memory: (spec.memory as never) ?? undefined,
      workflow: workflow.map((s) => ({
        id: s.id,
        type: s.type,
        name: s.name,
        description: s.description,
        toolId: s.toolId ?? undefined,
      })),
      triggers: triggers.map((t) => ({ type: t.type, config: t.config })),
      output: (spec.output as never) ?? undefined,
      permissions: {
        mode: String(permissions.mode ?? "read-only"),
        requiresApproval: permissions.requiresApproval ?? [],
      },
      guardrails: Array.isArray(spec.guardrails) ? (spec.guardrails as string[]) : [],
      approvalRules: permissions.requiresApproval ?? [],
      status: "draft",
    });

    return {
      agentId,
      agentName: finalName,
      version: 1,
      renamed: clash,
      packageId: parsed.pkg.manifest.packageId,
      sourceVersion: parsed.pkg.manifest.agentVersion,
      requiredTools: parsed.pkg.manifest.requiredTools,
      warnings: validation.warnings,
      checks: validation.checks,
    };
  },
});

/** Registry ids available in this deployment (import validation). */
export const registry = internalQuery({
  args: {},
  handler: async (
    ctx,
  ): Promise<{ toolIds: string[]; tools: Array<{ toolId: string; name: string; enabled: boolean }> }> => {
    const entries = await loadRegistryFor(ctx);
    return {
      toolIds: registryToolIds(entries),
      tools: entries.map((t) => ({
        toolId: t.toolId,
        name: t.name,
        enabled: t.enabled !== false,
      })),
    };
  },
});

/**
 * The caller's own stored secret material, so an export/import can prove none
 * of it was included in a package.
 *
 * Persisted secrets are ciphertext (`secrets.valueCipher`): the guard asserts
 * that no stored secret value — encrypted or not — ever appears in a package.
 * A legacy plaintext field from before the encrypted vault is checked too, so an
 * old row cannot slip a credential into an export.
 */
export const ownerSecretValues = internalQuery({
  args: { userId: v.string() },
  handler: async (ctx, args): Promise<string[]> => {
    const values: string[] = [];

    const rows = await ctx.db
      .query("secrets")
      .withIndex("by_user", (q) => q.eq("userId", args.userId))
      .collect();
    for (const row of rows) values.push(row.valueCipher);

    const legacy = (await ctx.db
      .query("settings")
      .withIndex("by_user", (q) => q.eq("userId", args.userId))
      .first()) as (Record<string, unknown> & { llmApiKey?: unknown }) | null;
    if (typeof legacy?.llmApiKey === "string" && legacy.llmApiKey.length >= 8) {
      values.push(legacy.llmApiKey);
    }

    return values;
  },
});

/** Names of the caller's agents (import never overwrites an existing agent). */
export const existingAgentNames = internalQuery({
  args: { userId: v.string() },
  handler: async (ctx, args): Promise<{ names: string[] }> => {
    const agents = await ctx.db
      .query("agents")
      .withIndex("by_user", (q) => q.eq("userId", args.userId))
      .collect();
    return { names: agents.map((a) => a.name) };
  },
});
