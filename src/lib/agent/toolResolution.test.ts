/// <reference types="vite/client" />

/**
 * AgentAIer — Tool Dependency Resolution & error classification E2E.
 *
 * Covers the lifecycle fix end to end against the REAL Convex functions
 * (convex-test): Architect → Specification → Validation → Dependency
 * Resolution → Compiler → Runtime. Nothing is stubbed; Live Mode is verified
 * against a local OpenAI-compatible server.
 *
 *   A. tool exists + enabled                    → PASS
 *   B. tool exists but disabled in the registry → TOOL_NOT_ENABLED
 *   C. tool does not exist                      → TOOL_NOT_FOUND
 *   D. tool configured (live executable)        → PASS in Live Mode
 *   E. tool needs configuration                 → TOOL_NOT_CONFIGURED
 *   F. Demo Mode without LLM API key            → PASS
 *   G. Live Mode without LLM API key            → LLM_NOT_CONFIGURED
 *   H. Live Mode with an invalid API key        → LLM_AUTH
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { convexTest } from "convex-test";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import schema from "../../convex/schema";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { parseErrorChain, actionForCode, type AgentErrorCode } from "./errors";
import { resolveToolDependencies, toSpecificationInput, type SpecInput } from "./resolution";
import type { ToolRegistryEntry } from "./validation";

const modules = import.meta.glob("../../convex/**/*.*s");
const ALICE = { subject: "user_alice|session_alice" };

function newBackend() {
  return convexTest(schema, modules);
}
type Backend = ReturnType<typeof newBackend>;
type Client = ReturnType<Backend["withIdentity"]>;

// ── Environment isolation (no ambient LLM key ⇒ Demo Mode is deterministic) ──
const LLM_ENV_KEYS = ["LLM_API_KEY", "LLM_API_URL", "LLM_MODEL", "LLM_PROVIDER", "LLM_TIMEOUT_MS"];
const savedEnv: Record<string, string | undefined> = {};

beforeAll(() => {
  for (const key of LLM_ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  // The Live Mode tests deliberately call their own loopback tool endpoint, so
  // the outbound guard is opened for exactly this file. Everywhere else it is
  // deny-by-default (see the SSRF suite).
  process.env.AGENT_HTTP_ALLOW_PRIVATE = "1";
});

afterAll(() => {
  for (const key of LLM_ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

// ── Fixtures ─────────────────────────────────────────────────────────────────

const RESEARCH_PROMPT =
  "Crea un agente di ricerca che cerchi informazioni online, confronti le fonti e produca un report.";

/** A specification with exactly the tools/workflow a test needs. */
function specWith(options: {
  name?: string;
  tools: Array<{ toolId: string; toolName?: string; enabled?: boolean }>;
  workflow: Array<{ id: string; type: string; name: string; toolId?: string }>;
  mode?: "read-only" | "read-create" | "read-modify" | "full-access";
}): SpecInput {
  return {
    name: options.name ?? "Resolution Test Agent",
    description: "Exercises tool dependency resolution",
    goal: "Use the declared tools to complete the task",
    role: "assistant",
    instructions: "Use only the configured tools and report what happened.",
    model: { provider: "openai", name: "gpt-4o", temperature: 0.3, maxTokens: 1024 },
    tools: options.tools.map((tool) => ({
      toolId: tool.toolId,
      toolName: tool.toolName ?? tool.toolId,
      enabled: tool.enabled !== false,
    })),
    knowledge: [],
    workflow: options.workflow,
    permissions: { mode: options.mode ?? "read-create", requiresApproval: [] },
    guardrails: [],
    memory: { type: "none" },
    triggers: [{ type: "manual" }],
    output: { format: "text" },
    humanApproval: false,
    version: 1,
    status: "draft",
  };
}

/** Persist an agent exactly like the UI does (canonical spec or legacy doc). */
async function createAgent(
  client: Client,
  spec: SpecInput,
  options: { persistSpecification?: boolean } = {},
): Promise<Id<"agents">> {
  const permissions = spec.permissions ?? { mode: "read-only" as const, requiresApproval: [] };
  return (await client.mutation(api.agents.create, {
    name: String(spec.name ?? "Untitled Agent"),
    description: String(spec.description ?? ""),
    goal: String(spec.goal ?? ""),
    instructions: String(spec.instructions ?? ""),
    domain: "Testing",
    ...(options.persistSpecification === false ? {} : { specification: spec }),
    model: {
      provider: spec.model?.provider ?? "openai",
      name: spec.model?.name ?? "gpt-4o",
      temperature: spec.model?.temperature,
      maxTokens: spec.model?.maxTokens,
    },
    toolIds: (spec.tools ?? []).map((tool) => tool.toolId),
    knowledge: [],
    memory: { type: "none" },
    workflow: (spec.workflow ?? []).map((step) => ({
      id: step.id,
      type: step.type,
      name: step.name,
      description: step.description,
      toolId: step.toolId ?? undefined,
    })),
    triggers: [{ type: "manual" }],
    output: { format: "text" },
    permissions: { mode: permissions.mode, requiresApproval: permissions.requiresApproval },
    guardrails: [],
    approvalRules: [],
    status: "draft",
  })) as unknown as Id<"agents">;
}

/** Flip the registry switch for a built-in tool (admin-level test fixture). */
async function setRegistryToolEnabled(backend: Backend, toolName: string, enabled: boolean) {
  await backend.run(async (ctx) => {
    const rows = await ctx.db.query("tools").collect();
    const row = rows.find((r) => r.name === toolName);
    if (!row) throw new Error(`Tool "${toolName}" is not seeded`);
    await ctx.db.patch(row._id, { enabled });
  });
}

// ── Local OpenAI-compatible provider (Live Mode) ─────────────────────────────
interface FakeProvider {
  baseUrl: string;
  origin: string;
  requests: Array<{ path: string; authorization: string | undefined }>;
  close: () => Promise<void>;
}

async function startProvider(
  reply: (requestIndex: number) => { status?: number; content?: string },
): Promise<FakeProvider> {
  const requests: Array<{ path: string; authorization: string | undefined }> = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => {
      raw += chunk.toString();
    });
    req.on("end", () => {
      const path = String(req.url ?? "");
      requests.push({ path, authorization: req.headers.authorization });

      // Minimal echo route so the Live HTTP executor has a real endpoint.
      if (path.includes("/tools/")) {
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: true, tool: "echo", received: raw ? JSON.parse(raw) : {} }));
        return;
      }

      const outcome = reply(requests.length - 1);
      res.statusCode = outcome.status ?? 200;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content:
                  outcome.content ??
                  JSON.stringify({ reasoning: "Plan derived from the task.", steps: [], finalOutput: "Done." }),
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    origin: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function useLiveProvider(client: Client, baseUrl: string, apiKey = "sk-test-resolution") {
  await client.mutation(api.settings.save, {
    llmProvider: "openai-compatible",
    llmBaseUrl: baseUrl,
    llmModel: "gpt-4o-mini",
    llmApiKey: apiKey,
    llmMode: "live",
  });
}

/** A runtime plan JSON as a provider would return it. */
function planJson(steps: unknown[], finalOutput: string) {
  return JSON.stringify({ reasoning: "Plan derived from the task.", steps, finalOutput });
}

// ─────────────────────────────────────────────────────────────────────────────
// Unit-level: dependency resolution + the agent-document normalization
// ─────────────────────────────────────────────────────────────────────────────
const registry: ToolRegistryEntry[] = [
  {
    toolId: "web_search",
    name: "Web Search",
    executor: "web_search",
    executable: true,
    mockResponse: { results: [] },
  },
  { toolId: "http_api", name: "HTTP API", executor: "http", executable: true },
  {
    toolId: "email_sender",
    name: "Email Sender",
    executor: "notify",
    executable: false,
    requiresApproval: true,
    requiresConfiguration: ["notification-provider"],
  },
  { toolId: "disabled_tool", name: "Disabled Tool", executor: "mock", executable: false, enabled: false },
];

describe("tool dependency resolution", () => {
  it("auto-enables a workflow-referenced registry tool that was not declared", () => {
    const spec = specWith({
      tools: [{ toolId: "web_search" }],
      workflow: [
        { id: "s1", type: "input", name: "Receive request" },
        { id: "s2", type: "tool_call", name: "Fetch and cross-check", toolId: "http_api" },
      ],
    });

    const resolution = resolveToolDependencies(spec, { registry, mode: "demo" });
    expect(resolution.ok).toBe(true);
    expect(resolution.tools.map((t) => t.toolId).sort()).toEqual(["http_api", "web_search"]);
    expect(resolution.autoEnabled).toEqual(["http_api"]);
    expect(resolution.issues.some((i) => i.code === "TOOL_AUTO_ENABLED")).toBe(true);
  });

  it("materializes the legacy agent-document `toolIds` assignment into tools", () => {
    const input = toSpecificationInput({
      name: "Research Sidekick",
      toolIds: ["web_search", "http_api"],
      workflow: [{ id: "s2", type: "tool_call", name: "Search sources", toolId: "web_search" }],
    });

    expect(input.tools?.map((t) => t.toolId)).toEqual(["web_search", "http_api"]);
    const resolution = resolveToolDependencies(input, { registry, mode: "demo" });
    expect(resolution.ok).toBe(true);
    expect(resolution.missing).toHaveLength(0);
  });

  it("reports a registry-disabled workflow tool as TOOL_NOT_ENABLED with structured details", () => {
    const spec = specWith({
      tools: [{ toolId: "web_search" }],
      workflow: [{ id: "s2", type: "tool_call", name: "Search sources", toolId: "disabled_tool" }],
    });

    const resolution = resolveToolDependencies(spec, { registry, mode: "demo" });
    expect(resolution.ok).toBe(false);
    const issue = resolution.issues.find((i) => i.code === "TOOL_NOT_ENABLED");
    expect(issue?.severity).toBe("error");
    expect(issue?.details?.toolId).toBe("disabled_tool");
    expect(issue?.details?.workflowStep).toBe("Search sources");
    expect(resolution.missing.map((m) => m.status)).toContain("not-enabled");
  });

  it("keeps Demo Mode runnable while flagging Live-only configuration gaps", () => {
    const spec = specWith({
      tools: [{ toolId: "email_sender" }],
      workflow: [
        { id: "s2", type: "tool_call", name: "Prepare welcome package", toolId: "email_sender" },
      ],
    });

    const demo = resolveToolDependencies(spec, { registry, mode: "demo" });
    expect(demo.ok).toBe(true);
    expect(demo.requirements[0].requiredConfiguration).toEqual([]);

    const live = resolveToolDependencies(spec, { registry, mode: "live" });
    const requirement = live.requirements.find((r) => r.toolId === "email_sender");
    expect(requirement?.status).toBe("not-configured");
    expect(requirement?.requiredConfiguration).toEqual(["notification-provider"]);
    // Nothing else the run needs can execute ⇒ this blocks.
    expect(live.ok).toBe(false);
    expect(live.issues.some((i) => i.code === "TOOL_NOT_CONFIGURED" && i.severity === "error")).toBe(
      true,
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// A. Tool exists and is enabled → PASS
// ─────────────────────────────────────────────────────────────────────────────
describe("E2E A — tool exists and is enabled", () => {
  it("passes preflight, compiles and runs the Research Sidekick in Demo Mode", async () => {
    const backend = newBackend();
    const client = backend.withIdentity(ALICE);

    const generated = await client.action(api.architect.generateSpecification, {
      goal: RESEARCH_PROMPT,
      domain: "Research",
    });
    const spec = generated.specification as unknown as SpecInput;
    const agentId = await createAgent(client, spec);

    const readiness = await client.query(api.preflight.check, { agentId });
    expect(readiness?.ok).toBe(true);
    expect(readiness?.errorCode).toBeNull();
    expect(readiness?.requiredTools.map((t) => t.toolId).sort()).toEqual(["http_api", "web_search"]);
    expect(readiness?.requiredTools.every((t) => t.status === "ready")).toBe(true);
    expect(readiness?.mode).toBe("demo");

    const compiled = await client.action(api.architect.validateAndCompile, { specification: spec });
    expect(compiled.ok).toBe(true);
    expect(compiled.config?.tools.map((t) => t.toolId).sort()).toEqual(["http_api", "web_search"]);

    const result = await client.action(api.runtime.executeAgent, {
      agentId: agentId as never,
      input: "fai una ricerca su opus 5.5",
    });
    expect(result.status).toBe("completed");
    expect(result.mode).toBe("demo");
    expect(result.usedTools).toContain("web_search");
    expect(
      result.steps.some((step) => step.type === "tool_call" && step.toolId === "web_search"),
    ).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// B. Tool exists but is disabled in the registry → TOOL_NOT_ENABLED
// ─────────────────────────────────────────────────────────────────────────────
describe("E2E B — tool exists but is not enabled", () => {
  it("returns a structured TOOL_NOT_ENABLED (never a generic/LLM error)", async () => {
    const backend = newBackend();
    const client = backend.withIdentity(ALICE);

    const generated = await client.action(api.architect.generateSpecification, {
      goal: RESEARCH_PROMPT,
      domain: "Research",
    });
    const spec = generated.specification as unknown as SpecInput;
    const agentId = await createAgent(client, spec);

    await setRegistryToolEnabled(backend, "Web Search", false);

    const readiness = await client.query(api.preflight.check, { agentId });
    expect(readiness?.ok).toBe(false);
    expect(readiness?.errorCode).toBe("TOOL_NOT_ENABLED");
    const required = readiness?.requiredTools.find((t) => t.toolId === "web_search");
    expect(required?.status).toBe("not-enabled");
    expect(required?.workflowSteps).toContain("Search sources");

    const compiled = await client.action(api.architect.validateAndCompile, { specification: spec });
    expect(compiled.ok).toBe(false);
    expect(compiled.errorCode).toBe("TOOL_NOT_ENABLED");
    const issue = compiled.validation.errors.find((e) => e.code === "TOOL_NOT_ENABLED");
    expect(issue?.details?.toolId).toBe("web_search");
    expect(issue?.details?.workflowStep).toBe("Search sources");

    await expect(
      client.action(api.runtime.executeAgent, { agentId: agentId as never, input: "Ricerca." }),
    ).rejects.toThrow(/TOOL_NOT_ENABLED/);

    // The failure is persisted with the tool code — and the UI classifies it
    // as a tool problem, not as an LLM connection problem.
    const executions = await client.query(api.executions.listByUser, {});
    expect(executions[0].status).toBe("failed");
    expect(executions[0].error?.code).toBe("TOOL_NOT_ENABLED");
    expect(parseErrorChain(new Error(executions[0].error?.message ?? "")).code).not.toMatch(/^LLM_/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// C. Tool does not exist → TOOL_NOT_FOUND
// ─────────────────────────────────────────────────────────────────────────────
describe("E2E C — tool does not exist", () => {
  it("reports TOOL_NOT_FOUND with the workflow step that needs it", async () => {
    const backend = newBackend();
    const client = backend.withIdentity(ALICE);
    await client.action(api.architect.generateSpecification, { goal: RESEARCH_PROMPT, domain: "Research" });

    const spec = specWith({
      name: "Ghost Tool Agent",
      tools: [{ toolId: "ghost_tool", toolName: "Ghost Tool" }],
      workflow: [{ id: "s2", type: "tool_call", name: "Use the ghost tool", toolId: "ghost_tool" }],
    });
    const agentId = await createAgent(client, spec);

    const compiled = await client.action(api.architect.validateAndCompile, { specification: spec });
    expect(compiled.ok).toBe(false);
    expect(compiled.errorCode).toBe("TOOL_NOT_FOUND");
    const issue = compiled.validation.errors.find((e) => e.code === "TOOL_NOT_FOUND");
    expect(issue?.details?.toolId).toBe("ghost_tool");
    expect(issue?.details?.workflowStep).toBe("Use the ghost tool");

    const readiness = await client.query(api.preflight.check, { agentId });
    expect(readiness?.requiredTools.find((t) => t.toolId === "ghost_tool")?.status).toBe("not-found");

    await expect(
      client.action(api.runtime.executeAgent, { agentId: agentId as never, input: "Run it." }),
    ).rejects.toThrow(/TOOL_NOT_FOUND/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// D. Tool configured → PASS in Live Mode (real HTTP executor, local provider)
// ─────────────────────────────────────────────────────────────────────────────
describe("E2E D — configured tool in Live Mode", () => {
  it("runs the executed tool for real against the configured endpoint", async () => {
    // One local server plays both roles: the OpenAI-compatible provider and the
    // endpoint the configured HTTP tool calls for real.
    let toolUrl = "";
    const provider = await startProvider((requestIndex) =>
      requestIndex === 0
        ? {
            // Turn 1: request the real tool. A final answer returned in the same
            // turn is NOT accepted — the model must see the observation first.
            content: planJson(
              [
                {
                  type: "tool_call",
                  name: "Fetch and cross-check",
                  description: "Call the configured endpoint",
                  toolId: "http_api",
                  toolInput: { method: "GET", url: toolUrl },
                },
              ],
              "(ignored: the tool has not run yet)",
            ),
          }
        : {
            // Turn 2: only reachable once the observation went back to the model.
            content: planJson([{ type: "output", name: "Deliver result" }], "Live run complete."),
          },
    );

    try {
      toolUrl = `${provider.origin}/tools/echo?q=opus`;

      const backend = newBackend();
      const client = backend.withIdentity(ALICE);
      await client.action(api.architect.generateSpecification, { goal: RESEARCH_PROMPT, domain: "Research" });
      await useLiveProvider(client, provider.baseUrl);

      const spec = specWith({
        name: "Live HTTP Agent",
        tools: [{ toolId: "http_api" }],
        workflow: [
          { id: "s1", type: "input", name: "Receive request" },
          { id: "s2", type: "tool_call", name: "Fetch and cross-check", toolId: "http_api" },
          { id: "s3", type: "output", name: "Deliver result" },
        ],
      });
      const agentId = await createAgent(client, spec);

      const readiness = await client.query(api.preflight.check, { agentId });
      expect(readiness?.ok).toBe(true);
      expect(readiness?.mode).toBe("live");

      const result = await client.action(api.runtime.executeAgent, {
        agentId: agentId as never,
        input: "fai una ricerca su opus 5.5",
      });
      expect(result.status).toBe("completed");
      expect(result.mode).toBe("live");
      expect(result.usedTools).toContain("http_api");

      // The provider was called for the completion AND the tool hit the
      // endpoint for real (no mock, no silent fallback).
      expect(provider.requests.some((r) => r.path.includes("/tools/echo"))).toBe(true);
      const toolStep = result.steps.find((step) => step.type === "tool_call");
      expect(String(toolStep?.output ?? "")).toContain("echo");

      // The observation forced a SECOND model turn: the run only reached its
      // final answer after the tool result was sent back (two completions, plus
      // the tool request itself).
      const completions = provider.requests.filter((r) => r.path.includes("/v1/chat/completions"));
      expect(completions).toHaveLength(2);
      expect(result.finalOutput).toBe("Live run complete.");
    } finally {
      await provider.close();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// E. Tool not configured → TOOL_NOT_CONFIGURED
// ─────────────────────────────────────────────────────────────────────────────
describe("E2E E — tool needs configuration", () => {
  it("blocks Live Mode with TOOL_NOT_CONFIGURED when nothing the run needs can execute", async () => {
    const provider = await startProvider(() => ({ status: 500 }));
    try {
      const backend = newBackend();
      const client = backend.withIdentity(ALICE);
      await client.action(api.architect.generateSpecification, { goal: RESEARCH_PROMPT, domain: "Research" });
      await useLiveProvider(client, provider.baseUrl);

      const spec = specWith({
        name: "Notification Agent",
        tools: [{ toolId: "email_sender", toolName: "Email Sender" }],
        workflow: [
          { id: "s1", type: "input", name: "Receive request" },
          { id: "s2", type: "tool_call", name: "Prepare welcome package", toolId: "email_sender" },
        ],
      });
      const agentId = await createAgent(client, spec);

      const readiness = await client.query(api.preflight.check, { agentId });
      expect(readiness?.ok).toBe(false);
      expect(readiness?.errorCode).toBe("TOOL_NOT_CONFIGURED");
      const requirement = readiness?.requiredTools.find((t) => t.toolId === "email_sender");
      expect(requirement?.status).toBe("not-configured");
      expect(requirement?.requiredConfiguration).toEqual(["notification-provider"]);

      await expect(
        client.action(api.runtime.executeAgent, { agentId: agentId as never, input: "Onboard Alice." }),
      ).rejects.toThrow(/TOOL_NOT_CONFIGURED/);

      const executions = await client.query(api.executions.listByUser, {});
      expect(executions[0].error?.code).toBe("TOOL_NOT_CONFIGURED");
    } finally {
      await provider.close();
    }
  });

  it("does not block when another required tool can still run (advisory warning only)", async () => {
    const provider = await startProvider(() => ({
      content: planJson([], "Report ready."),
    }));
    try {
      const backend = newBackend();
      const client = backend.withIdentity(ALICE);
      await client.action(api.architect.generateSpecification, { goal: RESEARCH_PROMPT, domain: "Research" });
      await useLiveProvider(client, provider.baseUrl);

      const spec = specWith({
        name: "Research Plus Email",
        tools: [{ toolId: "web_search" }, { toolId: "email_sender", toolName: "Email Sender" }],
        workflow: [
          { id: "s1", type: "input", name: "Receive topic" },
          { id: "s2", type: "tool_call", name: "Search sources", toolId: "web_search" },
          { id: "s3", type: "tool_call", name: "Prepare welcome package", toolId: "email_sender" },
        ],
      });
      const agentId = await createAgent(client, spec);

      const readiness = await client.query(api.preflight.check, { agentId });
      expect(readiness?.ok).toBe(true);
      expect(readiness?.requiredTools.find((t) => t.toolId === "email_sender")?.status).toBe(
        "not-configured",
      );
      const advisory = readiness?.issues.find(
        (issue) => issue.code === "TOOL_NOT_CONFIGURED" && issue.severity === "warning",
      );
      expect(advisory?.requiredConfiguration).toEqual(["notification-provider"]);
    } finally {
      await provider.close();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// F. Demo Mode without an LLM API key → PASS (legacy agent document shape)
// ─────────────────────────────────────────────────────────────────────────────
describe("E2E F — Demo Mode without an LLM API key", () => {
  it("runs an agent whose specification was never persisted (legacy document)", async () => {
    const backend = newBackend();
    const client = backend.withIdentity(ALICE);

    const generated = await client.action(api.architect.generateSpecification, {
      goal: RESEARCH_PROMPT,
      domain: "Research",
    });
    const spec = generated.specification as unknown as SpecInput;

    // Exactly the row CreateAgent used to produce: no `specification` field,
    // the tool assignment only in `toolIds`.
    const agentId = await createAgent(client, spec, { persistSpecification: false });
    const stored = await client.query(api.agents.get, { agentId: agentId as never });
    expect(stored?.specification).toBeUndefined();

    const readiness = await client.query(api.preflight.check, { agentId: agentId as never });
    expect(readiness?.ok).toBe(true);
    expect(readiness?.mode).toBe("demo");

    const result = await client.action(api.runtime.executeAgent, {
      agentId: agentId as never,
      input: "fai una ricerca su opus 5.5",
    });
    expect(result.status).toBe("completed");
    expect(result.mode).toBe("demo");
    expect(result.usedTools).toContain("web_search");

    // Demo Mode used the mock executor payload: no credential was required.
    const toolStep = result.steps.find((step) => step.type === "tool_call");
    expect(String(toolStep?.output ?? "")).toMatch(/Cost Optimization|results|source/i);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// G. Live Mode without an LLM API key → LLM_NOT_CONFIGURED
// ─────────────────────────────────────────────────────────────────────────────
describe("E2E G — Live Mode without an LLM API key", () => {
  it("fails explicitly instead of degrading to a demo run", async () => {
    const backend = newBackend();
    const client = backend.withIdentity(ALICE);
    await client.action(api.architect.generateSpecification, { goal: RESEARCH_PROMPT, domain: "Research" });

    const spec = specWith({
      name: "Research Sidekick",
      tools: [{ toolId: "web_search" }],
      workflow: [{ id: "s2", type: "tool_call", name: "Search sources", toolId: "web_search" }],
    });
    const agentId = await createAgent(client, spec);

    await client.mutation(api.settings.save, {
      llmProvider: "openai",
      llmMode: "live",
      llmApiKey: undefined,
    });

    await expect(
      client.action(api.runtime.executeAgent, { agentId: agentId as never, input: "Ricerca." }),
    ).rejects.toThrow(/LLM_NOT_CONFIGURED/);

    const message = await client
      .action(api.runtime.executeAgent, { agentId: agentId as never, input: "Ricerca." })
      .then(() => "no error")
      .catch((err: unknown) => (err instanceof Error ? err.message : String(err)));
    expect(message).toContain("LLM_NOT_CONFIGURED");
    expect(parseErrorChain(new Error(message)).code).toBe("LLM_NOT_CONFIGURED");

    // Nothing was executed and nothing was presented as a demo result.
    const executions = await client.query(api.executions.listByUser, {});
    expect(executions).toHaveLength(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// H. Live Mode with an invalid API key → LLM_AUTH
// ─────────────────────────────────────────────────────────────────────────────
describe("E2E H — Live Mode with an invalid API key", () => {
  it("surfaces LLM_AUTH from the provider", async () => {
    const provider = await startProvider(() => ({ status: 401 }));
    try {
      const backend = newBackend();
      const client = backend.withIdentity(ALICE);
      await client.action(api.architect.generateSpecification, { goal: RESEARCH_PROMPT, domain: "Research" });
      await useLiveProvider(client, provider.baseUrl, "sk-invalid-key");

      const spec = specWith({
        name: "Research Sidekick",
        tools: [{ toolId: "web_search" }],
        workflow: [{ id: "s2", type: "tool_call", name: "Search sources", toolId: "web_search" }],
      });
      const agentId = await createAgent(client, spec);

      await expect(
        client.action(api.runtime.executeAgent, { agentId: agentId as never, input: "Ricerca." }),
      ).rejects.toThrow(/LLM_AUTH/);

      const executions = await client.query(api.executions.listByUser, {});
      expect(executions[0].error?.code).toBe("LLM_AUTH");
      expect(parseErrorChain(new Error(executions[0].error?.message ?? "")).code).toBe("LLM_AUTH");
    } finally {
      await provider.close();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Cold start: readiness must be correct before the registry has been seeded
// ─────────────────────────────────────────────────────────────────────────────
describe("preflight on a fresh deployment", () => {
  it("resolves built-in tool definitions before the tools table is seeded", async () => {
    const backend = newBackend();
    const client = backend.withIdentity(ALICE);

    // No architect call: the tools table is still empty here.
    const spec = specWith({
      name: "Cold Start Agent",
      tools: [{ toolId: "web_search" }, { toolId: "http_api" }],
      workflow: [
        { id: "s1", type: "input", name: "Receive topic" },
        { id: "s2", type: "tool_call", name: "Search sources", toolId: "web_search" },
        { id: "s3", type: "tool_call", name: "Fetch and cross-check", toolId: "http_api" },
      ],
    });
    const agentId = await createAgent(client, spec);

    const rows = await backend.run(async (ctx) => await ctx.db.query("tools").collect());
    expect(rows).toHaveLength(0);

    const readiness = await client.query(api.preflight.check, { agentId });
    expect(readiness?.ok).toBe(true);
    expect(readiness?.boundTools.sort()).toEqual(["http_api", "web_search"]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Error classification: the UI must never label a spec/tool error as an LLM one
// ─────────────────────────────────────────────────────────────────────────────
describe("error classification", () => {
  const required: AgentErrorCode[] = [
    "LLM_NOT_CONFIGURED",
    "LLM_AUTH",
    "LLM_NETWORK",
    "SPEC_INVALID",
    "TOOL_NOT_ENABLED",
    "TOOL_NOT_CONFIGURED",
    "TOOL_NOT_FOUND",
  ];

  it("classifies every required code from the engine message", () => {
    for (const code of required) {
      const parsed = parseErrorChain(new Error(`${code}:concrete detail`));
      expect(parsed.code).toBe(code);
      expect(parsed.message).toBe("concrete detail");
    }
  });

  it("classifies engine codes wrapped by the Convex transport layer", () => {
    const wrapped = (code: string) =>
      new Error(
        `[CONVEX A(runtime:executeAgent)] [Request ID: 1f2e3d4c] Server Error\n` +
          `Uncaught Error: ${code}:Agent configuration is invalid: workflow problem.\n` +
          `    at handler (../convex/runtime.ts:1:1)`,
      );

    for (const code of required) {
      const parsed = parseErrorChain(wrapped(code));
      expect(parsed.code).toBe(code);
      expect(parsed.code).not.toBe("LLM_SERVER_ERROR");
      expect(parsed.message).toContain("Agent configuration is invalid");
      expect(parsed.message).not.toContain("Request ID");
    }
  });

  it("maps tool problems to the Configure tools action", () => {
    expect(actionForCode("TOOL_NOT_ENABLED")).toBe("configure-tool");
    expect(actionForCode("TOOL_NOT_CONFIGURED")).toBe("configure-tool");
    expect(actionForCode("TOOL_NOT_FOUND")).toBe("configure-tool");
    expect(actionForCode("LLM_NOT_CONFIGURED")).toBe("open-ai-settings");
  });

  it("classifies an unlabelled tool execution failure without inventing an LLM error", () => {
    expect(parseErrorChain(new Error("Tool \"Email Sender\" is disabled")).code).toBe(
      "TOOL_NOT_ENABLED",
    );
    expect(
      parseErrorChain(new Error("Tool \"X\" is not part of this agent's configuration.")).code,
    ).toBe("TOOL_NOT_AUTHORIZED");
  });
});
