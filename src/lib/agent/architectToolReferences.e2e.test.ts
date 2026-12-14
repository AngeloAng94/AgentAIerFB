/// <reference types="vite/client" />

/**
 * AgentAIer — Architect tool-reference gate (regression: the `document_analysis`
 * incident).
 *
 * A real Live Run produced agent `k179edkke49vzfnga4djcyex2d8fa5zw`
 * ("Document Analysis Assistant") whose model-generated specification declared
 * the tool `document_analysis` ("Document Analysis Tool") — a tool that exists in
 * no registry — and referenced it from the workflow step "Analyze Documents".
 * The Knowledge source itself was fine (one Markdown document, 32 chunks, ready);
 * the agent simply could not run, because Validation/Dependency
 * Resolution/Readiness all run AFTER the agent is persisted and therefore could
 * only report `TOOL_NOT_FOUND` ("Agent cannot run yet").
 *
 * These tests pin the fix at the only point that can prevent it — the Architect
 * generation path:
 *
 *   1/2. every unresolvable reference (declared `tools[]` AND workflow `toolId`s)
 *        is removed and reported, and a `tool_call` step that loses its tool is
 *        downgraded so the specification stays valid;
 *   3.   resolvable references (id or display name) are untouched;
 *   4.   the exact production specification now yields a runnable agent, and the
 *        Knowledge source is preserved as a first-class corpus entry (not a tool);
 *   5.   the prompt the model receives states that knowledge sources are not
 *        tools and that toolIds may only come from AVAILABLE TOOLS;
 *   6.   Demo Mode specifications are untouched by the gate;
 *   7.   the Architect never adds a tool to the registry.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { api } from "../../convex/_generated/api";
import type { AgentSpec } from "./spec";
import { normalizeToSpecification } from "./normalize";
import { dropUnresolvedToolReferences, resolveToolDependencies } from "./resolution";
import { validateSpecification, type ToolRegistryEntry } from "./validation";
import {
  ALICE,
  newBackend,
  startProvider,
  useLiveProvider,
  type Backend,
  type Client,
} from "./harness";

// ── Environment isolation (the scripted provider is a loopback server) ───────
const ENV_KEYS = [
  "LLM_API_KEY",
  "LLM_API_URL",
  "LLM_MODEL",
  "LLM_PROVIDER",
  "LLM_TIMEOUT_MS",
  "AGENT_LLM_ALLOW_PRIVATE",
];
const savedEnv: Record<string, string | undefined> = {};

beforeAll(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  delete process.env.LLM_API_KEY;
  delete process.env.LLM_API_URL;
  delete process.env.LLM_MODEL;
  delete process.env.LLM_PROVIDER;
  delete process.env.LLM_TIMEOUT_MS;
  process.env.AGENT_LLM_ALLOW_PRIVATE = "1";
});

afterAll(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

// ── Fixtures ─────────────────────────────────────────────────────────────────

const DOCUMENT_ANALYSIS_REQUEST =
  "Create an agent that analyzes uploaded documents and answers questions using only the information contained in those documents.";

/**
 * The specification the live model actually produced for the production agent
 * (rebuilt from the persisted document): a declared `document_analysis` tool and
 * a workflow step that references it. Note the step is typed `reasoning` — the
 * tool reference is what made it a hard dependency.
 */
const DOCUMENT_ANALYSIS_SPEC = {
  name: "Document Analysis Assistant",
  description:
    "This agent analyzes uploaded documents and answers questions using only the information contained in the provided knowledge base.",
  goal: "Analyze uploaded documents and answer questions using only the information contained in the provided knowledge base.",
  role: "assistant",
  instructions:
    "The agent should prioritize accuracy and relevance when answering questions based on the uploaded documents.",
  domain: "Research",
  model: { provider: "openai", name: "gpt-4o", temperature: 0.3, maxTokens: 4096 },
  tools: [{ toolId: "document_analysis", toolName: "Document Analysis Tool", enabled: true }],
  knowledge: [
    {
      id: "knowledge_1",
      name: "Uploaded Documents",
      type: "document",
      description: "Contains the documents uploaded for analysis.",
    },
  ],
  memory: {
    type: "short-term",
    description: "Remembers the context of the current session.",
  },
  workflow: [
    {
      id: "step_1",
      type: "input",
      name: "Receive Documents",
      description: "Receive and store uploaded documents for analysis.",
    },
    {
      id: "step_2",
      type: "reasoning",
      name: "Analyze Documents",
      description: "Analyze the content of the uploaded documents to extract relevant information.",
      toolId: "document_analysis",
    },
    {
      id: "step_3",
      type: "input",
      name: "Receive Question",
      description: "Receive a question from the user.",
    },
    {
      id: "step_4",
      type: "reasoning",
      name: "Formulate Answer",
      description: "Formulate an answer based on the information in the documents.",
    },
    {
      id: "step_5",
      type: "output",
      name: "Provide Answer",
      description: "Provide the formulated answer to the user.",
    },
  ],
  triggers: [{ type: "manual", config: "Triggered by a user question." }],
  output: { format: "text", description: "Answers with citations from the documents." },
  permissions: { mode: "read-only", requiresApproval: [] },
  guardrails: ["The agent must not infer information not present in the documents."],
  humanApproval: false,
  status: "draft",
};

/** A registry with two real built-ins and no document tool (as deployed). */
const REGISTRY: ToolRegistryEntry[] = [
  { toolId: "web_search", name: "Web Search", executor: "web_search", executable: true },
  { toolId: "http_api", name: "HTTP API", executor: "http", executable: true },
];

const CANONICAL_TOOL_NAMES = [
  "AWS Cost Explorer",
  "CRM Lookup",
  "Email Sender",
  "HTTP API",
  "Scheduler",
  "ServiceNow API",
  "Web Search",
];

/** Persist a generated specification exactly like CreateAgent.tsx does. */
async function persistGeneratedSpecification(client: Client, spec: Record<string, unknown>) {
  const tools = (spec.tools as Array<{ toolId: string }>) ?? [];
  const knowledge =
    (spec.knowledge as Array<{ id: string; name: string; type: string; description?: string }>) ??
    [];
  const workflow =
    (spec.workflow as Array<{
      id: string;
      type: string;
      name: string;
      description?: string;
      toolId?: string | null;
    }>) ?? [];
  return await client.mutation(api.agents.create, {
    name: String(spec.name),
    description: String(spec.description ?? ""),
    goal: String(spec.goal ?? ""),
    instructions: String(spec.instructions ?? ""),
    domain: String(spec.domain ?? ""),
    specification: spec,
    model: spec.model as never,
    toolIds: tools.map((tool) => tool.toolId),
    knowledge: knowledge.map((k) => ({
      id: k.id,
      name: k.name,
      type: k.type,
      description: k.description,
    })),
    memory: spec.memory as never,
    workflow: workflow.map((step) => ({
      id: step.id,
      type: step.type,
      name: step.name,
      description: step.description,
      toolId: typeof step.toolId === "string" && step.toolId.trim() !== "" ? step.toolId : undefined,
    })),
    triggers: [{ type: "manual" }],
    output: spec.output as never,
    permissions: { mode: "read-only", requiresApproval: [] },
    guardrails: (spec.guardrails as string[]) ?? [],
    approvalRules: [],
    status: "draft",
  });
}

/** Arrange a Live run: scripted provider + authenticated client (no settings yet). */
async function arrangeLive(replies: string[]) {
  const provider = await startProvider(replies);
  const backend = newBackend();
  return { provider, backend, client: backend.withIdentity(ALICE) };
}

function normalizedFixture(overrides: Record<string, unknown> = {}): AgentSpec {
  return normalizeToSpecification({ ...DOCUMENT_ANALYSIS_SPEC, ...overrides });
}

// ─────────────────────────────────────────────────────────────────────────────
// 1-3. The repair itself
// ─────────────────────────────────────────────────────────────────────────────

describe("dropUnresolvedToolReferences", () => {
  it("1 — removes a declared tool and a workflow reference the registry does not know, and reports it", () => {
    const spec = normalizedFixture();
    const { spec: cleaned, dropped } = dropUnresolvedToolReferences(spec, REGISTRY);

    // Exactly the invented tool is reported, with the step that required it.
    expect(dropped).toHaveLength(1);
    expect(dropped[0].toolId).toBe("document_analysis");
    expect(dropped[0].toolName).toBe("Document Analysis Tool");
    expect(dropped[0].workflowSteps).toEqual(["Analyze Documents"]);

    // Nothing referencing it survives anywhere in the specification.
    expect(cleaned.tools).toEqual([]);
    expect(JSON.stringify(cleaned)).not.toContain("document_analysis");
    expect(cleaned.workflow.find((step) => step.name === "Analyze Documents")?.toolId).toBeUndefined();

    // Knowledge is NOT a tool: the corpus entry is untouched, and the
    // specification is valid — so the agent can be persisted and run.
    expect(cleaned.knowledge).toHaveLength(1);
    expect(cleaned.knowledge[0].name).toBe("Uploaded Documents");
    const resolution = resolveToolDependencies(cleaned, { registry: REGISTRY, mode: "demo" });
    expect(resolution.ok).toBe(true);
    expect(validateSpecification(cleaned, REGISTRY, { mode: "demo", resolution }).valid).toBe(true);
  });

  it("2 — downgrades a tool_call step whose tool is unknown, instead of leaving an invalid reference", () => {
    const spec = normalizedFixture({
      tools: [{ toolId: "document_analysis", toolName: "Document Analysis Tool", enabled: true }],
      workflow: [
        { id: "s1", type: "input", name: "Receive request" },
        { id: "s2", type: "tool_call", name: "Analyze Documents", toolId: "document_analysis" },
        { id: "s3", type: "output", name: "Deliver answer" },
      ],
    });

    const { spec: cleaned, dropped } = dropUnresolvedToolReferences(spec, REGISTRY);
    const step = cleaned.workflow.find((s) => s.name === "Analyze Documents");
    expect(step?.type).toBe("reasoning");
    expect(step?.toolId).toBeUndefined();
    expect(dropped[0].workflowSteps).toEqual(["Analyze Documents"]);

    // A step stripped of its tool must not fail validation.
    const resolution = resolveToolDependencies(cleaned, { registry: REGISTRY, mode: "demo" });
    const validation = validateSpecification(cleaned, REGISTRY, { mode: "demo", resolution });
    expect(validation.valid).toBe(true);
    expect(validation.errors.map((e) => e.code)).not.toContain("WORKFLOW_TOOL_REF_MISSING");
  });

  it("3 — leaves resolvable references untouched (by id and by display name)", () => {
    const spec = normalizedFixture({
      tools: [
        { toolId: "web_search", toolName: "Web Search", enabled: true },
        { toolId: "http_api", toolName: "HTTP API", enabled: true },
      ],
      workflow: [
        { id: "s1", type: "input", name: "Receive topic" },
        { id: "s2", type: "tool_call", name: "Search sources", toolId: "web_search" },
        { id: "s3", type: "tool_call", name: "Fetch page", toolId: "HTTP API" },
        { id: "s4", type: "output", name: "Deliver report" },
      ],
    });

    const { spec: cleaned, dropped } = dropUnresolvedToolReferences(spec, REGISTRY);
    expect(dropped).toEqual([]);
    expect(cleaned.tools.map((t) => t.toolId)).toEqual(["web_search", "http_api"]);
    expect(cleaned.workflow.find((s) => s.name === "Search sources")?.toolId).toBe("web_search");
    // A display-name reference is normalized to the slug and still resolves.
    expect(cleaned.workflow.find((s) => s.name === "Fetch page")?.toolId).toBe("http_api");
    const resolution = resolveToolDependencies(cleaned, { registry: REGISTRY, mode: "demo" });
    expect(resolution.ok).toBe(true);
    expect(validateSpecification(cleaned, REGISTRY, { mode: "demo", resolution }).valid).toBe(true);
  });

  it("6 — a Demo Mode specification keeps every reference (the gate never strips a real tool)", async () => {
    const backend = newBackend();
    const client = backend.withIdentity(ALICE);
    const generated = await client.action(api.architect.generateSpecification, {
      goal: "Research a topic online and write a report with citations.",
      domain: "Research",
    });

    expect(generated.mode).toBe("demo");
    expect(generated.droppedTools).toEqual([]);
    const tools = (generated.specification as unknown as AgentSpec).tools;
    expect(tools.length).toBeGreaterThan(0);
    // Every declared tool is one the registry really has, by canonical name.
    for (const tool of tools) expect(CANONICAL_TOOL_NAMES).toContain(tool.toolName);
    const compiled = await client.action(api.architect.validateAndCompile, {
      specification: generated.specification,
    });
    expect(compiled.ok).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 4/5/7 — end to end, against the real Convex functions
// ─────────────────────────────────────────────────────────────────────────────

describe("Architect registry gate (Document Analysis Assistant)", () => {
  it("4/5 — the production specification becomes a runnable agent, knowledge stays a corpus entry", async () => {
    const live = await arrangeLive([
      // Turn 1: the model's specification (the exact production shape).
      JSON.stringify(DOCUMENT_ANALYSIS_SPEC),
      // Turn 2: the runtime answer once the agent is saved.
      JSON.stringify({
        reasoning: "Answered from the uploaded documents.",
        steps: [],
        finalOutput: "The uploaded document describes the Cloud vs Private architecture revision.",
      }),
    ]);

    try {
      await useLiveProvider(live.client, live.provider.baseUrl);

      const generated = await live.client.action(api.architect.generateSpecification, {
        goal: DOCUMENT_ANALYSIS_SPEC.goal,
        domain: "Research",
        request: DOCUMENT_ANALYSIS_REQUEST,
      });

      expect(generated.mode).toBe("live");
      const spec = generated.specification as unknown as AgentSpec;

      // The invented tool is gone from the specification AND reported.
      expect(JSON.stringify(spec)).not.toContain("document_analysis");
      expect(spec.tools).toEqual([]);
      expect(generated.droppedTools).toEqual([
        {
          toolId: "document_analysis",
          toolName: "Document Analysis Tool",
          workflowSteps: ["Analyze Documents"],
        },
      ]);

      // 5 — the prompt the model received states the two rules that prevent it.
      const systemPrompt = String(live.provider.requests[0]?.messages[0]?.content ?? "");
      expect(systemPrompt).toContain("KNOWLEDGE SOURCES ARE NOT TOOLS");
      expect(systemPrompt).toContain("AVAILABLE TOOLS:");
      expect(systemPrompt).toContain("- Web Search:");

      // Knowledge is preserved as the agent-scoped retrieval source.
      expect(spec.knowledge).toHaveLength(1);
      expect(spec.knowledge[0].name).toBe("Uploaded Documents");

      // The generated specification compiles, so it can be persisted at all.
      const compiled = await live.client.action(api.architect.validateAndCompile, {
        specification: spec,
      });
      expect(compiled.ok).toBe(true);
      expect(compiled.errorCode).toBeNull();
      expect(compiled.requiredTools.some((t) => t.status === "not-found")).toBe(false);

      // Persist exactly like the UI does, then verify readiness: no blocker and
      // no "Required tools … not found in the registry".
      const agentId = await persistGeneratedSpecification(
        live.client,
        spec as unknown as Record<string, unknown>,
      );
      const readiness = await live.client.query(api.preflight.check, { agentId });
      expect(readiness?.ok).toBe(true);
      expect(readiness?.errorCode).toBeNull();
      expect(readiness?.requiredTools.some((t) => t.status === "not-found")).toBe(false);
      expect(JSON.stringify(readiness)).not.toContain("document_analysis");

      // And the saved agent actually runs.
      const result = await live.client.action(api.runtime.executeAgent, {
        agentId: agentId as never,
        input: DOCUMENT_ANALYSIS_REQUEST,
      });
      expect(result.status).toBe("completed");
      expect(result.finalOutput).toContain("Cloud vs Private");
    } finally {
      await live.provider.close();
    }
  });

  it("7 — the Architect never adds a tool to the registry", async () => {
    const live = await arrangeLive([JSON.stringify(DOCUMENT_ANALYSIS_SPEC)]);

    try {
      await useLiveProvider(live.client, live.provider.baseUrl);
      await live.client.action(api.architect.generateSpecification, {
        goal: DOCUMENT_ANALYSIS_SPEC.goal,
        domain: "Research",
        request: DOCUMENT_ANALYSIS_REQUEST,
      });

      const names = await registryToolNames(live.backend);
      expect(names).toEqual(CANONICAL_TOOL_NAMES);
      expect(names.some((name) => /document/i.test(name))).toBe(false);
    } finally {
      await live.provider.close();
    }
  });
});

/** The tool registry as deployed (names only — the identity reconciliation owns). */
async function registryToolNames(backend: Backend): Promise<string[]> {
  const names = await backend.run(async (ctx) => {
    const rows = await ctx.db.query("tools").collect();
    return rows.map((row) => String(row.name));
  });
  return [...names].sort();
}
