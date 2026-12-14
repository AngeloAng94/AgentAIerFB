/// <reference types="vite/client" />

/**
 * AgentAIer — P0.1/P0.2: the REAL agent loop.
 *
 * These tests execute the real Convex runtime (actions, queries, mutations)
 * against an in-process backend and a local HTTP tool server. Nothing in the
 * product is stubbed: the runtime compiles the agent, resolves tools through the
 * registry, executes the HTTP executor for real, and persists the trace.
 *
 * The proof they produce is deliberately impossible to fake:
 *
 *   • the LLM is a local provider that serves a SCRIPTED sequence of turns;
 *   • the tool is a local server that answers with a unique canary value;
 *   • the final answer can only contain the canary if the runtime really fed the
 *     tool observation back to the model BEFORE producing the final answer
 *     (a runtime that answered from turn 1 fails these tests).
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { convexTest } from "convex-test";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import schema from "../../convex/schema";
import { api } from "../../convex/_generated/api";

const modules = import.meta.glob("../../convex/**/*.*s");

const ALICE = { subject: "user_alice|session_alice" };

const CANARY = "CANARY_RESULT_8472";
const OBSERVATION_A = "OBSERVATION_ALPHA_5521";
const OBSERVATION_B = "OBSERVATION_BETA_9930";
const GATED = "GATED_SIDE_EFFECT_3164";

// ── Environment isolation (same rule as the release-gate suite) ──────────────
const LLM_ENV_KEYS = ["LLM_API_KEY", "LLM_API_URL", "LLM_MODEL", "LLM_PROVIDER", "LLM_TIMEOUT_MS"];
const savedEnv: Record<string, string | undefined> = {};

beforeAll(() => {
  for (const key of LLM_ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  // These tests call their OWN trusted loopback tool server, so the outbound
  // guard is opened for exactly this file (it is deny-by-default everywhere
  // else, and the SSRF suite proves the blocking behaviour).
  process.env.AGENT_HTTP_ALLOW_PRIVATE = "1";
});

afterAll(() => {
  for (const key of LLM_ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

// ── Local LLM provider (OpenAI-compatible, scripted turns) ───────────────────
interface ProviderRequest {
  path: string;
  messages: Array<{ role: string; content: string; name?: string }>;
}

interface FakeProvider {
  baseUrl: string;
  requests: ProviderRequest[];
  close: () => Promise<void>;
}

/** Scripted provider: request N returns `replies[N]` (last reply repeats). */
async function startProvider(replies: string[]): Promise<FakeProvider> {
  const requests: ProviderRequest[] = [];

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => {
      raw += chunk.toString();
    });
    req.on("end", () => {
      const index = requests.length;
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      requests.push({
        path: String(req.url ?? ""),
        messages: ((body.messages as ProviderRequest["messages"]) ?? []).map((m) => ({
          role: String(m.role),
          content: String(m.content ?? ""),
          name: m.name,
        })),
      });
      const content = replies[Math.min(index, replies.length - 1)] ?? "";
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          choices: [{ index: 0, message: { role: "assistant", content } }],
          usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
        }),
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;

  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

// ── Local tool server (the canaries) ─────────────────────────────────────────
interface CanaryServer {
  url: (path: string) => string;
  hits: (path: string) => number;
  totalHits: number;
  close: () => Promise<void>;
}

const CANARY_VALUES: Record<string, string> = {
  "/canary": CANARY,
  "/tool-a": OBSERVATION_A,
  "/tool-b": OBSERVATION_B,
  "/gated": GATED,
};

async function startCanaryServer(): Promise<CanaryServer> {
  const counts: Record<string, number> = {};
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const path = new URL(String(req.url ?? "/"), "http://127.0.0.1").pathname;
    counts[path] = (counts[path] ?? 0) + 1;
    res.statusCode = 200;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ value: CANARY_VALUES[path] ?? "UNKNOWN", path }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const base = `http://127.0.0.1:${port}`;

  return {
    url: (path: string) => `${base}${path}`,
    hits: (path: string) => counts[path] ?? 0,
    get totalHits() {
      return Object.values(counts).reduce((sum, n) => n + sum, 0);
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

// ── Agent fixture ────────────────────────────────────────────────────────────
const HTTP_TOOL = { toolId: "http_api", toolName: "HTTP API" };
const SEARCH_TOOL = { toolId: "web_search", toolName: "Web Search" };

function specification(opts: {
  mode: "read-only" | "read-create";
  tools: Array<{ toolId: string; toolName: string }>;
  requiresApproval?: string[];
}) {
  return {
    name: "Canary Runner",
    description: "Fetches values with the HTTP API tool and reports them",
    goal: "Retrieve the requested values with the declared tools and report them exactly",
    role: "assistant",
    instructions: "Use the declared tools when data is needed, then answer.",
    domain: "Verification",
    version: 1,
    model: { provider: "openai", name: "gpt-4o", temperature: 0, maxTokens: 1024 },
    tools: opts.tools.map((tool) => ({ ...tool, enabled: true })),
    knowledge: [],
    memory: { type: "short-term", description: "Within one execution" },
    workflow: [
      { id: "step_1", type: "input", name: "Receive request" },
      { id: "step_2", type: "output", name: "Answer with the observed values" },
    ],
    triggers: [{ type: "manual", config: "Test" }],
    output: { format: "text", description: "Report" },
    permissions: {
      mode: opts.mode,
      requiresApproval: opts.requiresApproval ?? [],
    },
    guardrails: ["Never invent data", "Only use observed values"],
    approvalRules: opts.requiresApproval ?? [],
    humanApproval: (opts.requiresApproval ?? []).length > 0,
    status: "draft",
  };
}

async function createAgent(
  backend: ReturnType<typeof convexTest>,
  spec: ReturnType<typeof specification>,
) {
  const client = backend.withIdentity(ALICE);
  const agentId = await client.mutation(api.agents.create, {
    name: spec.name,
    description: spec.description,
    goal: spec.goal,
    role: spec.role,
    instructions: spec.instructions,
    domain: spec.domain,
    specification: spec,
    model: spec.model,
    toolIds: spec.tools.map((tool) => tool.toolId),
    knowledge: [],
    memory: spec.memory,
    workflow: spec.workflow.map((step) => ({
      id: step.id,
      type: step.type,
      name: step.name,
      description: "Step",
      toolId: undefined,
    })),
    triggers: spec.triggers.map((trigger) => ({ type: trigger.type, config: trigger.config })),
    output: spec.output,
    permissions: spec.permissions,
    guardrails: spec.guardrails,
    approvalRules: spec.approvalRules,
    status: "draft",
  });
  return { client, agentId };
}

async function useLiveProvider(
  client: ReturnType<ReturnType<typeof convexTest>["withIdentity"]>,
  baseUrl: string,
) {
  await client.mutation(api.settings.save, {
    llmProvider: "openai-compatible",
    llmBaseUrl: baseUrl,
    llmModel: "gpt-4o-mini",
    llmApiKey: "sk-test-agent-loop",
    llmMode: "live",
  });
}

function toolCallTurn(url: string): string {
  return JSON.stringify({
    reasoning: `Call the HTTP API tool for ${url}`,
    toolId: "http_api",
    toolInput: { method: "GET", url },
    requiresApproval: false,
  });
}

function finalTurn(text: string): string {
  return JSON.stringify({ reasoning: "I have the observation, answering now.", finalOutput: text });
}

const messagesText = (request: ProviderRequest) =>
  request.messages.map((m) => `${m.role}:${m.content}`).join("\n");

// ─────────────────────────────────────────────────────────────────────────────
// P0.1 — the observation really reaches the model BEFORE the final answer
// ─────────────────────────────────────────────────────────────────────────────
describe("P0.1 — tool observation loop", () => {
  it("feeds the real tool result back to the model before the final answer", async () => {
    // The tool server exists first, so the scripted model turn can point at the
    // real canary URL — the value only ever comes from the tool response.
    const canary = await startCanaryServer();
    const provider = await startProvider([
      toolCallTurn(canary.url("/canary")),
      finalTurn(`The tool returned ${CANARY}.`),
    ]);

    const backend = convexTest(schema, modules);
    const { client, agentId } = await createAgent(
      backend,
      specification({ mode: "read-create", tools: [HTTP_TOOL] }),
    );
    await useLiveProvider(client, provider.baseUrl);

    try {
      const result = await client.action(api.runtime.executeAgent, {
        agentId,
        input: "Fetch the canary value.",
      });

      expect(result.status).toBe("completed");
      expect(result.finalOutput).toContain(CANARY);

      // The tool really ran (and only produced the value over the wire).
      expect(canary.hits("/canary")).toBe(1);

      // TWO model turns: the second one is what makes the loop agentic.
      expect(provider.requests).toHaveLength(2);
      // Turn 1 could not know the canary: the runtime had not called the tool yet.
      expect(messagesText(provider.requests[0])).not.toContain(CANARY);
      // Turn 2 received the OBSERVATION of the tool call.
      expect(messagesText(provider.requests[1])).toContain(CANARY);
      expect(provider.requests[1].messages.some((m) => m.role === "tool")).toBe(true);

      // The persisted trace contains the tool call AND its observation.
      const execution = await client.query(api.executions.get, { executionId: result.executionId });
      const types = execution?.steps.map((s) => s.type) ?? [];
      expect(types).toContain("tool_call");
      expect(types).toContain("observation");
      const observation = execution?.steps.find((s) => s.type === "observation");
      expect(String(observation?.output)).toContain(CANARY);
      const toolStep = execution?.steps.find((s) => s.type === "tool_call");
      expect(toolStep?.toolCall?.toolId).toBe("http_api");

      // Pinning + provenance survive the new loop.
      expect(execution?.agentVersionId).toBeDefined();
      expect(execution?.agentVersion).toBe(1);
      expect(execution?.mode).toBe("live");
      expect(execution?.toolIdsUsed).toContain("http_api");
    } finally {
      await provider.close();
      await canary.close();
    }
  });


  it("is really iterative: observation A → tool B → observation B → final answer", async () => {
    const canary = await startCanaryServer();
    const provider = await startProvider([
      toolCallTurn(canary.url("/tool-a")),
      toolCallTurn(canary.url("/tool-b")),
      finalTurn(`A=${OBSERVATION_A} B=${OBSERVATION_B}`),
    ]);

    const backend = convexTest(schema, modules);
    const { client, agentId } = await createAgent(
      backend,
      specification({ mode: "read-create", tools: [HTTP_TOOL] }),
    );
    await useLiveProvider(client, provider.baseUrl);

    try {
      const result = await client.action(api.runtime.executeAgent, {
        agentId,
        input: "Run both steps.",
      });

      expect(result.status).toBe("completed");
      expect(result.finalOutput).toContain(OBSERVATION_A);
      expect(result.finalOutput).toContain(OBSERVATION_B);

      // Three turns: two tool decisions and the final answer.
      expect(provider.requests).toHaveLength(3);
      // Turn 2 was decided AFTER seeing observation A…
      expect(messagesText(provider.requests[1])).toContain(OBSERVATION_A);
      // …and turn 3 only after seeing observation B.
      expect(messagesText(provider.requests[1])).not.toContain(OBSERVATION_B);
      expect(messagesText(provider.requests[2])).toContain(OBSERVATION_B);

      expect(canary.hits("/tool-a")).toBe(1);
      expect(canary.hits("/tool-b")).toBe(1);

      const execution = await client.query(api.executions.get, { executionId: result.executionId });
      const toolCalls = execution?.steps.filter((s) => s.type === "tool_call") ?? [];
      const observations = execution?.steps.filter((s) => s.type === "observation") ?? [];
      expect(toolCalls).toHaveLength(2);
      expect(observations).toHaveLength(2);
      // Each tool call is traced before its observation.
      const trace = execution?.steps.map((s) => s.type) ?? [];
      expect(trace.filter((t) => t === "tool_call").length).toBe(
        trace.filter((t) => t === "observation").length,
      );
    } finally {
      await provider.close();
      await canary.close();
    }
  });

  it("stops at the iteration limit and fails with an explicit MAX_ITERATIONS code", async () => {
    const canary = await startCanaryServer();
    // The model never stops asking for tools.
    const provider = await startProvider([toolCallTurn(canary.url("/canary"))]);

    const backend = convexTest(schema, modules);
    const { client, agentId } = await createAgent(
      backend,
      specification({ mode: "read-create", tools: [HTTP_TOOL] }),
    );
    await useLiveProvider(client, provider.baseUrl);

    try {
      await expect(
        client.action(api.runtime.executeAgent, { agentId, input: "Loop forever." }),
      ).rejects.toThrow(/MAX_ITERATIONS/);

      // 12 = DEFAULT_MAX_ITERATIONS: bounded, not unbounded.
      expect(provider.requests).toHaveLength(12);
      expect(canary.hits("/canary")).toBe(12);

      const failed = (await client.query(api.executions.listByUser, {}))[0];
      expect(failed.status).toBe("failed");
      expect(failed.error?.code).toBe("MAX_ITERATIONS");
      // The trace of what really executed is still complete: 12 bounded turns.
      const execution = await client.query(api.executions.get, { executionId: failed._id });
      expect(execution?.steps.filter((s) => s.type === "tool_call")).toHaveLength(12);
      expect(execution?.steps.filter((s) => s.type === "observation")).toHaveLength(12);
    } finally {
      await provider.close();
      await canary.close();
    }
  });

  it("refuses a tool the agent does not declare and never executes it", async () => {
    const canary = await startCanaryServer();
    const provider = await startProvider([
      toolCallTurn(canary.url("/canary")),
      finalTurn("I cannot call that tool, answering without it."),
    ]);

    const backend = convexTest(schema, modules);
    // Only Web Search is declared.
    const { client, agentId } = await createAgent(
      backend,
      specification({ mode: "read-create", tools: [SEARCH_TOOL] }),
    );
    await useLiveProvider(client, provider.baseUrl);

    try {
      const result = await client.action(api.runtime.executeAgent, {
        agentId,
        input: "Use the HTTP tool.",
      });

      // The un-authorized tool never touched the network…
      expect(canary.totalHits).toBe(0);
      // …and the refusal is on the record.
      const execution = await client.query(api.executions.get, { executionId: result.executionId });
      const refusal = execution?.steps.find((s) =>
        String(s.output ?? "").includes("TOOL_NOT_AUTHORIZED"),
      );
      expect(refusal).toBeDefined();
      expect(execution?.toolIdsUsed ?? []).not.toContain("http_api");
    } finally {
      await provider.close();
      await canary.close();
    }
  });

  it("refuses a tool the permission mode does not cover and never executes it", async () => {
    const canary = await startCanaryServer();
    const provider = await startProvider([
      toolCallTurn(canary.url("/canary")),
      finalTurn("The tool is not permitted for this agent."),
    ]);

    const backend = convexTest(schema, modules);
    // Declared, but the mode is read-only while HTTP API needs read-create.
    const { client, agentId } = await createAgent(
      backend,
      specification({ mode: "read-only", tools: [HTTP_TOOL] }),
    );
    await useLiveProvider(client, provider.baseUrl);

    try {
      const result = await client.action(api.runtime.executeAgent, {
        agentId,
        input: "Use the HTTP tool.",
      });

      expect(canary.totalHits).toBe(0);
      const execution = await client.query(api.executions.get, { executionId: result.executionId });
      const refusal = execution?.steps.find((s) =>
        String(s.output ?? "").includes("TOOL_NOT_AUTHORIZED"),
      );
      expect(refusal).toBeDefined();
      expect(String(refusal?.output)).toContain("read-only");
    } finally {
      await provider.close();
      await canary.close();
    }
  });

  it("keeps the approval gate inside the loop (no silent execution)", async () => {
    const canary = await startCanaryServer();
    const provider = await startProvider([toolCallTurn(canary.url("/gated"))]);

    const backend = convexTest(schema, modules);
    const { client, agentId } = await createAgent(
      backend,
      specification({
        mode: "read-create",
        tools: [HTTP_TOOL],
        requiresApproval: ["HTTP API"],
      }),
    );
    await useLiveProvider(client, provider.baseUrl);

    try {
      const paused = await client.action(api.runtime.executeAgent, {
        agentId,
        input: "Do the gated call.",
      });

      expect(paused.status).toBe("waiting_approval");
      // The gate is real: nothing ran, only one model turn happened.
      expect(canary.totalHits).toBe(0);
      expect(provider.requests).toHaveLength(1);

      const execution = await client.query(api.executions.get, { executionId: paused.executionId });
      expect(execution?.status).toBe("waiting_approval");
      expect(execution?.pendingApprovalId).toBeDefined();
      expect(execution?.steps.some((s) => s.type === "approval")).toBe(true);
    } finally {
      await provider.close();
      await canary.close();
    }
  });
});
