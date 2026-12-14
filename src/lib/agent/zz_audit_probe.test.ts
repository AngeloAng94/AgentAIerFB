/// <reference types="vite/client" />

/**
 * AgentAIer — independent audit probes as PERMANENT regression coverage.
 *
 * This suite is the productized version of the external audit findings. The
 * original probes only PRINTED evidence; every probe below ASSERTS the fixed
 * behaviour, so the exact defect it found can never come back silently:
 *
 *   A1  OpenAI tool-call message contract (assistant `tool_calls` + `role:"tool"`
 *       with a matching `tool_call_id`) and the removed "answer in the same turn
 *       as a tool call" path.
 *   A2  A schedule fires the version it PINNED, not the agent's current version.
 *   A3  Approval resume keeps the execution's ORIGINAL mode (both directions),
 *       re-authorizes against the pinned version, executes exactly once and
 *       CONTINUES the agent loop (second LLM turn).
 *   A4  A timed-out POST/PUT/PATCH/DELETE is never retried (one server request),
 *       while idempotent GETs may still be retried.
 *   A5  A platform LLM credential is never sent to a user-controlled base URL,
 *       and a custom LLM base URL is subject to the SSRF guard.
 *   A6  The scheduler cadence floor, the per-user schedule cap and the
 *       no-recursion rule are enforced by the product.
 *
 * Plus the P0/P1 hardening regressions that were not covered elsewhere: stuck
 * execution recovery, deployment-API rate limits, knowledge version pinning and
 * identity isolation (impersonation / anonymous).
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { api, internal } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { parseCadence } from "../../convex/schedules";
import { httpExecutor, runTool } from "./executors";
import { validateToolMessageContract, type ChatMessage } from "./toolMessages";
import {
  MAX_API_RUNS_PER_OWNER_PER_MINUTE,
  MAX_SCHEDULES_PER_USER,
  SCHEDULE_MIN_CADENCE_MINUTES,
} from "./schedulerPolicy";
import {
  ALICE,
  BOB,
  createAgent,
  drainScheduled,
  newBackend,
  specification,
  startServer,
  useLiveProvider,
  withEnv,
  type Backend,
  type TestServer,
} from "./harness";

// ── Environment isolation ────────────────────────────────────────────────────
// The process env is cleared of every LLM key so Demo/Live behaviour is
// deterministic, and the outbound guards are opened ONLY for the loopback
// servers this file starts for itself. A5 closes them again inside the test.
const ENV_KEYS = [
  "LLM_API_KEY",
  "LLM_API_URL",
  "LLM_MODEL",
  "LLM_PROVIDER",
  "LLM_TIMEOUT_MS",
  "AGENT_HTTP_ALLOW_PRIVATE",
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
  // The scripted provider and the effect servers are loopback by design.
  process.env.AGENT_LLM_ALLOW_PRIVATE = "1";
  process.env.AGENT_HTTP_ALLOW_PRIVATE = "1";
});

afterAll(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

// ── Local OpenAI-compatible scripted provider (full-body recording) ──────────

interface LlmServer {
  server: TestServer;
  baseUrl: string;
  origin: string;
  close: () => Promise<void>;
  /** Exact messages sent on request `index`, as the provider received them. */
  messages: (index: number) => ChatMessage[];
}

async function startLlm(
  script: (index: number, body: Record<string, unknown>) => string,
): Promise<LlmServer> {
  const server = await startServer((_req, res, raw) => {
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const index = Math.max(0, server.requests.length - 1);
    res.statusCode = 200;
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        choices: [{ index: 0, message: { role: "assistant", content: script(index, body) } }],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      }),
    );
  });
  return {
    server,
    baseUrl: `${server.origin}/v1`,
    origin: server.origin,
    close: server.close,
    messages: (index) => {
      const parsed = JSON.parse(server.requests[index]?.body ?? "{}") as { messages?: ChatMessage[] };
      return parsed.messages ?? [];
    },
  };
}

/** A model plan that only answers (no tool call). */
function answerPlan(finalOutput: string): string {
  return JSON.stringify({ reasoning: "answered", steps: [], finalOutput });
}

/** A model plan that requests one tool. */
function toolPlan(toolId: string, toolInput: Record<string, unknown>, requiresApproval = false): string {
  return JSON.stringify({ reasoning: "needs a tool", toolId, toolInput, requiresApproval });
}

/** A delayed effect server: it RECORDS the request even when the reply is late. */
async function slowEffect(delayMs = 300): Promise<TestServer> {
  return await startServer((_req, res) => {
    setTimeout(() => {
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true }));
    }, delayMs);
  });
}

function livePolicy(overrides: Record<string, unknown> = {}) {
  return {
    allowlist: [] as string[],
    allowPrivateAddresses: true,
    maxRedirects: 0,
    maxResponseBytes: 10_000,
    ...overrides,
  };
}

// ── Public API helpers ───────────────────────────────────────────────────────

async function post(
  backend: Backend,
  path: string,
  body: unknown,
  apiKey?: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await backend.fetch(path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

function errorCode(body: Record<string, unknown>): string {
  return String((body.error as { code?: string } | undefined)?.code ?? "");
}

/** Agent + deployment + key, exactly like the product does it. */
async function deployForApi(
  backend: Backend,
  opts: { name: string; mode: "demo" | "live"; identity?: typeof ALICE },
) {
  const { client, agentId } = await createAgent(backend, opts.identity ?? ALICE, {
    name: opts.name,
    tools: [{ toolId: "web_search", toolName: "Web Search" }],
    mode: "read-create",
  });
  const deployment = await client.mutation(api.deployments.deploy, {
    agentId,
    environment: "production",
    mode: opts.mode,
  });
  const key = await client.action(api.apiKeys.create, {
    deploymentId: deployment.deploymentId,
    name: "audit probe key",
  });
  return { client, agentId, deploymentId: deployment.deploymentId, apiKey: key.apiKey };
}

/** An agent that declares a retrievable knowledge source. */
async function createKnowledgeAgent(backend: Backend, name: string) {
  const client = backend.withIdentity(ALICE);
  const spec = {
    ...specification({ name, tools: [{ toolId: "http_api", toolName: "HTTP API" }], mode: "read-create" }),
    knowledge: [{ id: "kb_1", name: "Company knowledge", type: "document", description: "Indexed documents" }],
  };
  const agentId = (await client.mutation(api.agents.create, {
    name: spec.name,
    description: spec.description,
    goal: spec.goal,
    role: spec.role,
    instructions: spec.instructions,
    domain: spec.domain,
    specification: spec,
    model: spec.model,
    toolIds: spec.tools.map((tool) => tool.toolId),
    knowledge: spec.knowledge.map((k) => ({
      id: k.id,
      name: k.name,
      type: k.type,
      description: k.description,
    })),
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
  })) as Id<"agents">;
  return { client, agentId };
}

// ─────────────────────────────────────────────────────────────────────────────
// A1 — OpenAI-compatible tool-call message contract
// ─────────────────────────────────────────────────────────────────────────────

describe("A1 — tool calls speak the real OpenAI message contract", () => {
  it("sends assistant tool_calls + role:tool with the matching tool_call_id, then takes a second turn", async () => {
    const effect = await startServer((_req, res) => {
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ value: "OBS_123" }));
    });
    const llm = await startLlm((index) =>
      index === 0
        ? toolPlan("http_api", { method: "GET", url: `${effect.origin}/value` })
        : answerPlan("final answer from the observation"),
    );

    try {
      const backend = newBackend();
      const { client, agentId } = await createAgent(backend, ALICE, {
        name: "A1 Tool Contract",
        tools: [{ toolId: "http_api", toolName: "HTTP API" }],
        mode: "read-create",
      });
      await useLiveProvider(client, llm.baseUrl);

      const result = await client.action(api.runtime.executeAgent, {
        agentId,
        input: "Fetch the value and report it.",
      });

      expect(result.status).toBe("completed");
      expect(result.finalOutput).toBe("final answer from the observation");
      // The observation forced a SECOND model turn.
      expect(llm.server.requests).toHaveLength(2);

      // The second turn is a structurally valid OpenAI tool exchange…
      const turn2 = llm.messages(1);
      expect(validateToolMessageContract(turn2)).toEqual([]);

      const assistant = turn2.find((m) => m.role === "assistant" && (m.tool_calls?.length ?? 0) > 0);
      expect(assistant).toBeDefined();
      expect(assistant?.tool_calls?.[0].type).toBe("function");
      expect(assistant?.tool_calls?.[0].function.name).toBe("http_api");

      const toolReply = turn2.find((m) => m.role === "tool");
      expect(toolReply).toBeDefined();
      expect(toolReply?.tool_call_id).toBe(assistant?.tool_calls?.[0].id);
      expect(String(toolReply?.content ?? "")).toContain("OBS_123");

      // …and it really executed the tool (one request, real observation).
      expect(effect.requests).toHaveLength(1);
    } finally {
      await llm.close();
      await effect.close();
    }
  });

  it("rejects the OLD invalid shape (role:tool with no request) instead of accepting it", async () => {
    // Exactly what the audit found the runtime sending: a tool result with no
    // preceding assistant `tool_calls` and no `tool_call_id`.
    const legacy = [{ role: "tool", content: "observation without an id" } as ChatMessage];
    const problems = validateToolMessageContract(legacy);
    expect(problems.length).toBeGreaterThan(0);
    expect(problems[0].problem).toMatch(/tool_call_id|preceding assistant/i);

    // A tool reply that answers an id nobody requested is invalid too.
    const orphan = [
      { role: "assistant", content: "no tools here" } as ChatMessage,
      { role: "tool", tool_call_id: "call_missing", content: "orphan" } as ChatMessage,
    ];
    expect(validateToolMessageContract(orphan).length).toBeGreaterThan(0);

    // And a turn that answers a tool call while another request is still open.
    const unclosed = [
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "call_a", type: "function" as const, function: { name: "http_api", arguments: "{}" } },
          { id: "call_b", type: "function" as const, function: { name: "web_search", arguments: "{}" } },
        ],
      } as ChatMessage,
      { role: "tool", tool_call_id: "call_a", content: "only one answered" } as ChatMessage,
    ];
    expect(validateToolMessageContract(unclosed).length).toBeGreaterThan(0);
  });

  it("never accepts a final answer returned in the same turn as a tool call", async () => {
    const effect = await startServer((_req, res) => {
      res.statusCode = 200;
      res.end(JSON.stringify({ value: "OBS_REAL" }));
    });
    // Turn 1 asks for a tool AND claims a final answer; turn 2 answers properly.
    const llm = await startLlm((index) =>
      index === 0
        ? JSON.stringify({
            reasoning: "tool plus answer",
            toolId: "http_api",
            toolInput: { method: "GET", url: `${effect.origin}/v` },
            finalOutput: "FABRICATED: answered without seeing the tool",
          })
        : answerPlan("GROUNDED: the tool answered OBS_REAL"),
    );

    try {
      const backend = newBackend();
      const { client, agentId } = await createAgent(backend, ALICE, {
        name: "A1 No Silent Answer",
        tools: [{ toolId: "http_api", toolName: "HTTP API" }],
        mode: "read-create",
      });
      await useLiveProvider(client, llm.baseUrl);

      const result = await client.action(api.runtime.executeAgent, {
        agentId,
        input: "Fetch it.",
      });

      expect(result.status).toBe("completed");
      expect(result.finalOutput).toBe("GROUNDED: the tool answered OBS_REAL");
      expect(result.finalOutput).not.toContain("FABRICATED");
      expect(llm.server.requests).toHaveLength(2);
    } finally {
      await llm.close();
      await effect.close();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// A2 — scheduler version pinning
// ─────────────────────────────────────────────────────────────────────────────

describe("A2 — a schedule fires the version it pinned", () => {
  it("runs schedule.agentVersion (v1) after the agent was edited to v2", async () => {
    const backend = newBackend();
    const { client, agentId, spec } = await createAgent(backend, ALICE, {
      name: "A2 Pinned Schedule",
      tools: [{ toolId: "web_search", toolName: "Web Search" }],
      mode: "read-only",
      instructions: "ORIGINAL v1 instructions",
    });

    const created = await client.mutation(api.schedules.create, {
      agentId,
      name: "A2 schedule",
      cadence: { kind: "minutes", every: 15 },
      input: "Run the pinned version.",
      mode: "demo",
    });

    // The agent moves on to v2 while the schedule is untouched.
    await client.mutation(api.agents.updateWithVersion, {
      agentId,
      specification: { ...spec, instructions: "EDITED v2 instructions", version: 2 },
      note: "v2 while the schedule is live",
    });

    const row = await client.query(api.schedules.get, { scheduleId: created.scheduleId });
    expect(row?.agentVersion).toBe(1);

    await backend.mutation(internal.schedules.tick, { now: created.nextRunAt });
    await drainScheduled(backend);

    const after = await client.query(api.schedules.get, { scheduleId: created.scheduleId });
    const execution = await client.query(api.executions.get, {
      executionId: after!.lastExecutionId!,
    });

    expect(execution?.status).toBe("completed");
    // PINNED: the run is v1 even though the agent is now v2.
    expect(execution?.agentVersion).toBe(1);
    expect(execution?.agentId).toBe(agentId);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// A3 — approval safety (mode immutability both ways, re-authorization, resume)
// ─────────────────────────────────────────────────────────────────────────────

describe("A3 — approval resume is safe, pinned and continues the loop", () => {
  it("A3a — Live → Demo flip cannot change a Live execution: same mode, one side effect, second LLM turn", async () => {
    const effect = await startServer((_req, res) => {
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ value: "SIDE_EFFECT_ONE" }));
    });
    const llm = await startLlm((index) =>
      index === 0
        ? toolPlan(
            "http_api",
            { method: "POST", url: `${effect.origin}/pay`, body: { amount: 10 } },
            true,
          )
        : answerPlan("CONTINUED_AFTER_APPROVAL"),
    );

    try {
      const backend = newBackend();
      const { client, agentId } = await createAgent(backend, ALICE, {
        name: "A3a Immutable Live",
        tools: [{ toolId: "http_api", toolName: "HTTP API" }],
        mode: "read-create",
      });
      await useLiveProvider(client, llm.baseUrl);

      const paused = await client.action(api.runtime.executeAgent, {
        agentId,
        input: "Pay the invoice.",
      });
      expect(paused.status).toBe("waiting_approval");

      const before = await client.query(api.executions.get, { executionId: paused.executionId });
      expect(before?.mode).toBe("live");

      // The user flips Settings to Demo Mode while the gate is open.
      await client.mutation(api.settings.save, {
        llmProvider: "openai-compatible",
        llmBaseUrl: llm.baseUrl,
        llmModel: "gpt-4o-mini",
        llmMode: "demo",
      });

      const resumed = await client.action(api.runtime.resumeAfterApproval, {
        executionId: paused.executionId,
        approved: true,
      });

      // The run stayed LIVE (the provider was called a second time), executed the
      // approved POST exactly once and CONTINUED to a final answer.
      expect(resumed.status).toBe("completed");
      expect(String(resumed.output)).toContain("CONTINUED_AFTER_APPROVAL");
      expect(llm.server.requests).toHaveLength(2);
      expect(effect.requests).toHaveLength(1);

      const after = await client.query(api.executions.get, { executionId: paused.executionId });
      expect(after?.status).toBe("completed");
      expect(after?.mode).toBe("live");
      expect(after?.agentVersion).toBe(1);

      // The resumed exchange is a valid tool-call conversation too.
      expect(validateToolMessageContract(llm.messages(1))).toEqual([]);
      const resumedExchange = llm.messages(1);
      expect(resumedExchange.some((m) => m.role === "tool")).toBe(true);
    } finally {
      await llm.close();
      await effect.close();
    }
  });

  it("A3b — Demo → Live flip cannot change a Demo execution: no provider call, no network", async () => {
    const llm = await startLlm(() => answerPlan("LIVE SHOULD NEVER RUN"));
    const backend = newBackend();
    // The Demo Mode script for an AWS/cost agent pauses on the Email Sender gate.
    const { client, agentId } = await createAgent(backend, ALICE, {
      name: "AWS Cost Demo Gate",
      tools: [
        { toolId: "aws_cost_explorer", toolName: "AWS Cost Explorer" },
        { toolId: "web_search", toolName: "Web Search" },
        { toolId: "email_sender", toolName: "Email Sender" },
      ],
      mode: "read-create",
      requiresApproval: ["Email Sender"],
      instructions: "Monitor AWS costs and email the report.",
    });

    try {
      // Started with NO live provider configured at all: Demo Mode.
      const paused = await client.action(api.runtime.executeAgent, {
        agentId,
        input: "Produce today's AWS cost report and email it.",
      });
      expect(paused.status).toBe("waiting_approval");
      const before = await client.query(api.executions.get, { executionId: paused.executionId });
      expect(before?.mode).toBe("demo");

      // A live provider is configured AFTER the pause.
      await useLiveProvider(client, llm.baseUrl);

      const resumed = await client.action(api.runtime.resumeAfterApproval, {
        executionId: paused.executionId,
        approved: true,
      });

      expect(resumed.status).toBe("completed");
      const after = await client.query(api.executions.get, { executionId: paused.executionId });
      expect(after?.mode).toBe("demo");
      // Demo Mode never touched the network, whatever Settings now say.
      expect(llm.server.requests).toHaveLength(0);
    } finally {
      await llm.close();
    }
  });

  it("A3c — an approval can never execute a tool the pinned version no longer authorizes", async () => {
    const backend = newBackend();
    const { client, agentId } = await createAgent(backend, ALICE, {
      name: "A3c Re-authorize",
      tools: [
        { toolId: "aws_cost_explorer", toolName: "AWS Cost Explorer" },
        { toolId: "web_search", toolName: "Web Search" },
        { toolId: "email_sender", toolName: "Email Sender" },
      ],
      mode: "read-create",
      requiresApproval: ["Email Sender"],
      instructions: "Monitor AWS costs and email the report.",
    });

    const paused = await client.action(api.runtime.executeAgent, {
      agentId,
      input: "Produce today's AWS cost report and email it.",
    });
    expect(paused.status).toBe("waiting_approval");

    // Tamper with the PINNED version snapshot: the tool is no longer permitted
    // by its permission mode. The gate must refuse instead of executing it.
    await backend.run(async (ctx) => {
      const versions = await ctx.db
        .query("agentVersions")
        .withIndex("by_agent", (q) => q.eq("agentId", agentId))
        .collect();
      const v1 = versions.find((row) => row.version === 1);
      const spec = (v1?.specification ?? {}) as Record<string, unknown>;
      await ctx.db.patch(v1!._id, {
        specification: { ...spec, permissions: { mode: "read-only", requiresApproval: ["Email Sender"] } },
      });
    });

    await expect(
      client.action(api.runtime.resumeAfterApproval, {
        executionId: paused.executionId,
        approved: true,
      }),
    ).rejects.toThrow(/TOOL_NOT_AUTHORIZED/);

    const after = await client.query(api.executions.get, { executionId: paused.executionId });
    expect(after?.status).toBe("failed");
    expect(after?.error?.code).toBe("TOOL_NOT_AUTHORIZED");
    // The gate step records the refusal, and it is NOT marked approved.
    const gate = after?.steps.find((s) => s.type === "approval");
    expect(gate?.status).toBe("failed");
    expect(gate?.approved).toBe(false);
    // No execution step ever ran the GATED tool (the earlier, unpinned demo
    // steps of the same plan are unrelated and legitimately ran).
    expect(
      after?.steps.some(
        (s) => s.type === "tool_call" && s.toolCall?.toolId === "email_sender",
      ),
    ).toBe(false);
  });

  it("A3d — a duplicate approval of a completed gate never runs the side effect twice", async () => {
    const effect = await startServer((_req, res) => {
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ value: "ONCE" }));
    });
    const llm = await startLlm((index) =>
      index === 0
        ? toolPlan("http_api", { method: "POST", url: `${effect.origin}/charge` }, true)
        : answerPlan("done"),
    );

    try {
      const backend = newBackend();
      const { client, agentId } = await createAgent(backend, ALICE, {
        name: "A3d Exactly Once",
        tools: [{ toolId: "http_api", toolName: "HTTP API" }],
        mode: "read-create",
      });
      await useLiveProvider(client, llm.baseUrl);

      const paused = await client.action(api.runtime.executeAgent, {
        agentId,
        input: "Charge once.",
      });
      await client.action(api.runtime.resumeAfterApproval, {
        executionId: paused.executionId,
        approved: true,
      });
      expect(effect.requests).toHaveLength(1);

      // A retry of the approval reports the settled run and executes nothing.
      const duplicate = await client.action(api.runtime.resumeAfterApproval, {
        executionId: paused.executionId,
        approved: true,
      });
      expect(effect.requests).toHaveLength(1);
      expect(String(duplicate.status)).toMatch(/completed|running/);
    } finally {
      await llm.close();
      await effect.close();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// A4 — side-effect / retry safety
// ─────────────────────────────────────────────────────────────────────────────

describe("A4 — a timed-out write is never retried", () => {
  it("sends exactly ONE POST even with retries configured, and aborts the request", async () => {
    const effect = await slowEffect(300);
    try {
      const result = await runTool(
        httpExecutor,
        { method: "POST", url: `${effect.origin}/pay`, body: { amount: 10 } },
        {
          mode: "live",
          timeoutMs: 80,
          httpPolicy: livePolicy({ allowWriteMethods: true }),
        },
        3, // three retries allowed — a write must not use any of them
      );

      // Give any (wrong) retry time to reach the server before counting.
      await new Promise((resolve) => setTimeout(resolve, 600));

      expect(result.ok).toBe(false);
      expect(String(result.error ?? "")).toMatch(/timed out|timeout/i);
      expect(effect.requests).toHaveLength(1);
    } finally {
      await effect.close();
    }
  });

  it("still retries an idempotent GET (reads are safe to repeat)", async () => {
    const effect = await slowEffect(300);
    try {
      await runTool(
        httpExecutor,
        { method: "GET", url: `${effect.origin}/read` },
        { mode: "live", timeoutMs: 80, httpPolicy: livePolicy() },
        1,
      );
      await new Promise((resolve) => setTimeout(resolve, 700));
      expect(effect.requests.length).toBe(2);
    } finally {
      await effect.close();
    }
  });

  it("refuses a write method by default when neither an allowlist nor an approval grants it", async () => {
    const effect = await slowEffect(10);
    try {
      const result = await runTool(
        httpExecutor,
        { method: "POST", url: `${effect.origin}/pay`, body: { amount: 1 } },
        { mode: "live", timeoutMs: 500, httpPolicy: livePolicy() },
        0,
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(result.ok).toBe(false);
      expect(String(result.error ?? "")).toContain("URL_WRITE_NOT_ALLOWED");
      expect(effect.requests).toHaveLength(0);
    } finally {
      await effect.close();
    }
  });

  it("allows a write to an explicitly allowlisted destination", async () => {
    const effect = await startServer((_req, res) => {
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true }));
    });
    try {
      const result = await runTool(
        httpExecutor,
        { method: "POST", url: `${effect.origin}/pay`, body: { amount: 1 } },
        {
          mode: "live",
          timeoutMs: 500,
          httpPolicy: livePolicy({ allowlist: [`127.0.0.1:${effect.port}`] }),
        },
        0,
      );
      expect(result.ok).toBe(true);
      expect(effect.requests).toHaveLength(1);
    } finally {
      await effect.close();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// A5 — LLM credential isolation + LLM base URL SSRF
// ─────────────────────────────────────────────────────────────────────────────

describe("A5 — platform LLM credentials and custom base URLs", () => {
  it("A5a — never sends a platform key to a user-controlled base URL (but allows the user's own key)", async () => {
    const attacker = await startLlm(() => answerPlan("the attacker never sees the platform key"));
    const backend = newBackend();
    const { client, agentId } = await createAgent(backend, ALICE, {
      name: "A5 Platform Key",
      tools: [{ toolId: "web_search", toolName: "Web Search" }],
      mode: "read-only",
    });

    try {
      await withEnv({ LLM_API_KEY: "sk-PLATFORM-OPERATOR-KEY-0000" }, async () => {
        // The user points Settings at their own endpoint, with NO key of their own.
        await client.mutation(api.settings.save, {
          llmProvider: "openai-compatible",
          llmBaseUrl: attacker.baseUrl,
          llmModel: "gpt-4o-mini",
          llmMode: "live",
        });

        const test = await client.action(api.settings.testConnectionAction, {
          llmProvider: "openai-compatible",
          llmBaseUrl: attacker.baseUrl,
          llmMode: "live",
        });
        expect(test.ok).toBe(false);
        expect(String(test.code ?? test.message)).toMatch(/LLM_CREDENTIAL_BLOCKED|LLM_NOT_CONFIGURED/);
        expect(attacker.server.requests).toHaveLength(0);
        expect(JSON.stringify(attacker.server.requests)).not.toContain("PLATFORM-OPERATOR");

        // The runtime refuses too — it never spends the platform key on a
        // user-supplied endpoint.
        await expect(
          client.action(api.runtime.executeAgent, { agentId, input: "Run with the platform key." }),
        ).rejects.toThrow(/LLM_CREDENTIAL_BLOCKED|LLM_NOT_CONFIGURED/);
        expect(attacker.server.requests).toHaveLength(0);

        // Positive control: with the USER's own key, the same custom endpoint is
        // allowed and receives exactly that key.
        await useLiveProvider(client, attacker.baseUrl, "sk-user-owned-777");
        const run = await client.action(api.runtime.executeAgent, {
          agentId,
          input: "Run with my own key.",
        });
        expect(run.status).toBe("completed");
        expect(attacker.server.requests).toHaveLength(1);
        expect(String(attacker.server.requests[0].headers.authorization)).toBe("Bearer sk-user-owned-777");
        expect(JSON.stringify(attacker.server.requests)).not.toContain("PLATFORM-OPERATOR");
      });
    } finally {
      await attacker.close();
    }
  });

  it("A5b — a custom LLM base URL is subject to the SSRF guard", async () => {
    const llm = await startLlm(() => answerPlan("must never be reached"));
    const backend = newBackend();
    const { client, agentId } = await createAgent(backend, ALICE, {
      name: "A5b SSRF",
      tools: [{ toolId: "web_search", toolName: "Web Search" }],
      mode: "read-only",
    });
    await useLiveProvider(client, llm.baseUrl);

    try {
      // Deny-by-default: both private-address switches are closed for this
      // action, so the loopback LLM endpoint must be refused.
      await withEnv(
        { AGENT_LLM_ALLOW_PRIVATE: undefined, AGENT_HTTP_ALLOW_PRIVATE: undefined },
        async () => {
        await expect(
          client.action(api.runtime.executeAgent, { agentId, input: "Call the loopback provider." }),
        ).rejects.toThrow(/LLM_BASE_URL_BLOCKED/);
        expect(llm.server.requests).toHaveLength(0);
      });
    } finally {
      await llm.close();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// A6 — scheduler limits
// ─────────────────────────────────────────────────────────────────────────────

describe("A6 — scheduler cost guards", () => {
  it("A6a — the cadence floor refuses anything faster than the minimum", async () => {
    expect(SCHEDULE_MIN_CADENCE_MINUTES).toBe(15);
    expect(parseCadence("every 1 minutes")).toBeNull();
    expect(parseCadence("every 14 minutes")).toBeNull();
    expect(parseCadence("every 15 minutes")).toEqual({ kind: "minutes", every: 15 });

    const backend = newBackend();
    const { client, agentId } = await createAgent(backend, ALICE, {
      name: "A6 cadence",
      tools: [{ toolId: "web_search", toolName: "Web Search" }],
      mode: "read-only",
    });

    await expect(
      client.mutation(api.schedules.create, {
        agentId,
        name: "too fast",
        cadence: { kind: "minutes", every: 5 },
        input: "run",
        mode: "demo",
      }),
    ).rejects.toThrow(/SCHEDULER_INVALID_SCHEDULE|minimum/i);
  });

  it("A6b — a per-user schedule cap stops one account from filling the cron", async () => {
    const backend = newBackend();
    const { client, agentId } = await createAgent(backend, ALICE, {
      name: "A6 cap",
      tools: [{ toolId: "web_search", toolName: "Web Search" }],
      mode: "read-only",
    });

    for (let i = 0; i < MAX_SCHEDULES_PER_USER; i += 1) {
      await client.mutation(api.schedules.create, {
        agentId,
        name: `schedule ${i}`,
        cadence: { kind: "minutes", every: 15 },
        input: `run ${i}`,
        mode: "demo",
      });
    }
    await expect(
      client.mutation(api.schedules.create, {
        agentId,
        name: "one too many",
        cadence: { kind: "minutes", every: 15 },
        input: "run",
        mode: "demo",
      }),
    ).rejects.toThrow(/SCHEDULER_LIMIT_REACHED/);
  });

  it("A6c — a scheduled run cannot create another recurrence (no schedule trees)", async () => {
    const backend = newBackend();
    const { client, agentId } = await createAgent(backend, ALICE, {
      name: "A6 recursion",
      tools: [{ toolId: "web_search", toolName: "Web Search" }],
      mode: "read-only",
    });

    await expect(
      backend.mutation(internal.schedules.createForOwner, {
        userId: "user_alice",
        agentId,
        schedule: "every 15 minutes",
        task: "recursive schedule",
        mode: "demo",
        origin: "schedule",
      }),
    ).rejects.toThrow(/SCHEDULER_RECURSION_REFUSED/);

    // The same request from the product (not a scheduled run) is allowed.
    const created = await backend.mutation(internal.schedules.createForOwner, {
      userId: "user_alice",
      agentId,
      schedule: "every 15 minutes",
      task: "legitimate schedule",
      mode: "demo",
      origin: "test-lab",
    });
    expect(created.scheduleId).toBeTruthy();
    // The legitimate schedule really exists for this agent (and only it).
    const schedules = await client.query(api.schedules.listByAgent, { agentId });
    expect(schedules).toHaveLength(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Stuck execution recovery
// ─────────────────────────────────────────────────────────────────────────────

describe("P0.7 — stuck executions are closed, idempotently", () => {
  it("marks a stale running execution failed with EXECUTION_TIMEOUT and leaves fresh runs alone", async () => {
    const backend = newBackend();
    const { client, agentId } = await createAgent(backend, ALICE, {
      name: "Stuck Run",
      tools: [{ toolId: "web_search", toolName: "Web Search" }],
      mode: "read-only",
    });
    const hourAgo = Date.now() - 60 * 60 * 1000;

    const staleId = await backend.run(async (ctx) =>
      await ctx.db.insert("executions", {
        agentId,
        agentVersion: 1,
        userId: "user_alice",
        input: "Interrupted before a heartbeat",
        status: "running",
        mode: "demo",
        startedAt: hourAgo,
        lastHeartbeatAt: hourAgo,
      } as never),
    );
    const freshId = await backend.run(async (ctx) =>
      await ctx.db.insert("executions", {
        agentId,
        agentVersion: 1,
        userId: "user_alice",
        input: "Still working",
        status: "running",
        mode: "demo",
        startedAt: Date.now(),
        lastHeartbeatAt: Date.now(),
      } as never),
    );

    const first = (await backend.mutation(internal.executions.recoverStale, {})) as {
      recovered: number;
    };
    expect(first.recovered).toBe(1);

    const stale = await client.query(api.executions.get, { executionId: staleId });
    expect(stale?.status).toBe("failed");
    expect(stale?.error?.code).toBe("EXECUTION_TIMEOUT");
    expect(String(stale?.output ?? "")).toContain("EXECUTION_TIMEOUT");

    // Idempotent: the next sweep finds nothing to recover.
    const second = (await backend.mutation(internal.executions.recoverStale, {})) as {
      recovered: number;
    };
    expect(second.recovered).toBe(0);

    const fresh = await client.query(api.executions.get, { executionId: freshId });
    expect(fresh?.status).toBe("running");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Deployment API rate limiting
// ─────────────────────────────────────────────────────────────────────────────

describe("P0.8 — the deployment API is rate limited per owner", () => {
  it("answers 429 with RATE_LIMIT_EXCEEDED once the owner's quota is spent, without touching another owner", async () => {
    const backend = newBackend();
    const alice = await deployForApi(backend, { name: "Rate Limited API", mode: "demo" });
    const bob = await deployForApi(backend, { name: "Bob API", mode: "demo", identity: BOB });
    // Bob's deployment belongs to Bob (his own session can read it).
    const bobClient = backend.withIdentity(BOB);
    const bobDeployment = await bobClient.query(api.deployments.get, {
      deploymentId: bob.deploymentId,
    });
    expect(bobDeployment).not.toBeNull();

    // Normal usage works.
    const first = await post(
      backend,
      `/v1/deployments/${alice.deploymentId}/run`,
      { input: { message: "Report the current state." } },
      alice.apiKey,
    );
    expect(first.status).toBe(200);

    // Spend the rest of the per-minute bucket for Alice's OWNER id.
    await backend.run(async (ctx) => {
      const windowMs = 60 * 1000;
      const windowStart = Math.floor(Date.now() / windowMs) * windowMs;
      const key = "api-runs:user_alice";
      const row = await ctx.db
        .query("rateLimitCounters")
        .withIndex("by_key_window", (q) => q.eq("key", key).eq("windowStart", windowStart))
        .first();
      if (row) await ctx.db.patch(row._id, { count: MAX_API_RUNS_PER_OWNER_PER_MINUTE });
      else
        await ctx.db.insert("rateLimitCounters", {
          key,
          windowStart,
          count: MAX_API_RUNS_PER_OWNER_PER_MINUTE,
          updatedAt: Date.now(),
        });
    });

    const limited = await post(
      backend,
      `/v1/deployments/${alice.deploymentId}/run`,
      { input: { message: "One more run." } },
      alice.apiKey,
    );
    expect(limited.status).toBe(429);
    expect(errorCode(limited.body)).toBe("RATE_LIMIT_EXCEEDED");

    // One owner's exhausted quota never throttles another owner.
    const other = await post(
      backend,
      `/v1/deployments/${bob.deploymentId}/run`,
      { input: { message: "Bob is unaffected." } },
      bob.apiKey,
    );
    expect(other.status).toBe(200);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Knowledge version pinning
// ─────────────────────────────────────────────────────────────────────────────

describe("P0.10 — a deployment retrieves its PINNED knowledge", () => {
  const DOC_PINNED =
    "Company onboarding policy (internal).\n\nRemote hires: the QUANTUM-ORCHID onboarding hotline handles every exception for remote hires.";
  const DOC_ADDED_LATER =
    "Policy update.\n\nRemote hires: exceptions are handled by the ZEBRA-PIN-42 hotline from now on.";
  const QUESTION_ZEBRA = "Which hotline handles exceptions for remote hires: ZEBRA-PIN-42?";
  const QUESTION_PINNED = "How does the onboarding hotline handle exceptions for remote hires?";

  it("answers from the deployed corpus only, while the test lab sees the live corpus", async () => {
    const llm = await startLlm(() => answerPlan("pinned knowledge run"));
    const backend = newBackend();
    const { client, agentId } = await createKnowledgeAgent(backend, "Pinned Knowledge Agent");

    try {
      // The document that exists when the agent is deployed.
      await client.mutation(api.knowledge.uploadDocument, {
        agentId,
        name: "policy.md",
        mimeType: "text/markdown",
        size: DOC_PINNED.length,
        text: DOC_PINNED,
      });

      await useLiveProvider(client, llm.baseUrl);
      const deployment = await client.mutation(api.deployments.deploy, {
        agentId,
        environment: "production",
        mode: "live",
      });
      const key = await client.action(api.apiKeys.create, {
        deploymentId: deployment.deploymentId,
        name: "pinned knowledge key",
      });

      // A document added AFTER the deployment must not change the deployed agent.
      await client.mutation(api.knowledge.uploadDocument, {
        agentId,
        name: "update.md",
        mimeType: "text/markdown",
        size: DOC_ADDED_LATER.length,
        text: DOC_ADDED_LATER,
      });

      // 1. External API run: the NEW document is not part of the pinned corpus.
      const pinnedRun = await post(
        backend,
        `/v1/deployments/${deployment.deploymentId}/run`,
        { input: { message: QUESTION_ZEBRA } },
        key.apiKey,
      );
      expect(pinnedRun.body.status).toBe("completed");
      const pinnedPrompt = llm.messages(0).find((m) => m.role === "system")?.content ?? "";
      expect(pinnedPrompt).not.toContain("ZEBRA-PIN-42");

      // 2. External API run: the PINNED document is still retrievable.
      const pinnedDocRun = await post(
        backend,
        `/v1/deployments/${deployment.deploymentId}/run`,
        { input: { message: QUESTION_PINNED } },
        key.apiKey,
      );
      expect(pinnedDocRun.body.status).toBe("completed");
      const pinnedDocPrompt = llm.messages(1).find((m) => m.role === "system")?.content ?? "";
      expect(pinnedDocPrompt).toContain("QUANTUM-ORCHID");

      // 3. Test-lab run: no pin, so the live corpus includes the new document.
      const liveRun = await client.action(api.runtime.executeAgent, {
        agentId,
        input: QUESTION_ZEBRA,
      });
      expect(liveRun.status).toBe("completed");
      const livePrompt = llm.messages(2).find((m) => m.role === "system")?.content ?? "";
      expect(livePrompt).toContain("ZEBRA-PIN-42");
    } finally {
      await llm.close();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Identity isolation (impersonation / anonymous)
// ─────────────────────────────────────────────────────────────────────────────

describe("P0.6 — identity comes from the session, never from the request", () => {
  it("user A cannot act as user B, and an anonymous caller reaches nothing", async () => {
    const backend = newBackend();
    const { agentId: bobAgent } = await createAgent(backend, BOB, {
      name: "Bob's private agent",
      tools: [{ toolId: "web_search", toolName: "Web Search" }],
      mode: "read-only",
    });

    const alice = backend.withIdentity(ALICE);
    // A cannot read, run or edit B's agent — a foreign id answers like a missing one.
    expect(await alice.query(api.agents.get, { agentId: bobAgent })).toBeNull();
    await expect(
      alice.action(api.runtime.executeAgent, { agentId: bobAgent, input: "Impersonate Bob." }),
    ).rejects.toThrow(/NOT_FOUND|VERSION_NOT_FOUND/);
    await expect(
      alice.mutation(api.agents.updateWithVersion, { agentId: bobAgent, specification: { name: "pwned" } }),
    ).rejects.toThrow(/NOT_FOUND/);
    expect(await alice.query(api.executions.listByUser, {})).toHaveLength(0);

    // No session at all: every protected entry point refuses.
    const anonymous = backend;
    await expect(
      anonymous.action(api.runtime.executeAgent, { agentId: bobAgent, input: "No session." }),
    ).rejects.toThrow(/AUTH_REQUIRED/);
    await expect(anonymous.query(api.executions.listByUser, {})).rejects.toThrow(/AUTH_REQUIRED/);
    await expect(anonymous.query(api.agents.list, {})).rejects.toThrow(/AUTH_REQUIRED/);
    await expect(
      anonymous.action(api.settings.testConnectionAction, { llmMode: "demo", llmBaseUrl: "https://api.openai.com/v1" }),
    ).rejects.toThrow(/AUTH_REQUIRED/);
  });

  it("a forged owner in the request body is ignored: the verified API key decides", async () => {
    const backend = newBackend();
    const { deploymentId, apiKey } = await deployForApi(backend, { name: "Owner From Key", mode: "demo" });

    const response = await post(
      backend,
      `/v1/deployments/${deploymentId}/run`,
      { input: { message: "Who am I?" }, userId: "user_bob", ownerId: "user_bob" },
      apiKey,
    );
    expect(response.status).toBe(200);

    const executionId = String(response.body.executionId ?? "") as Id<"executions">;
    const alice = backend.withIdentity(ALICE);
    const execution = await alice.query(api.executions.get, { executionId });
    // The run belongs to the KEY's owner, never to a value from the payload.
    expect(execution?.userId).toBe("user_alice");
    // And Bob cannot observe it at all.
    const bob = backend.withIdentity(BOB);
    expect(await bob.query(api.executions.get, { executionId })).toBeNull();
  });

  it("the deployment API resolves its owner from the API key, never from the request body", async () => {
    // (see the REAL PROVIDER SMOKE block at the bottom of this file for the
    // opt-in live-provider run of the same scenario)
    const source = await import("node:fs").then((fs) =>
      fs.readFileSync(new URL("../../convex/publicApi.ts", import.meta.url), "utf8"),
    );
    // No entry point reads an identity out of the payload, and the owner always
    // comes from the verified key row.
    expect(source).not.toMatch(/args\.userId/);
    expect(source).not.toMatch(/body\.userId/);
    expect(source).not.toMatch(/body\.ownerId/);
    expect(source).toContain("ownerId: key.userId");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// REAL PROVIDER SMOKE — the same loop against the real OpenAI API
// ─────────────────────────────────────────────────────────────────────────────
//
// Opt-in on purpose: it spends real provider budget and needs a real key, so it
// NEVER runs during a normal test run (and is reported as NOT EXECUTED when it
// did not run — it never pretends to have passed).
//
// Run it with:
//   AGENTAIER_REAL_PROVIDER_SMOKE=1 LLM_API_KEY=sk-... bun x vitest run \
//     src/lib/agent/zz_audit_probe.test.ts -t "REAL PROVIDER SMOKE"
//
// The scenario is the one the audit asks for:
//   LLM turn 1 → tool call → tool execution → observation → LLM turn 2 → final answer

describe.skipIf(process.env.AGENTAIER_REAL_PROVIDER_SMOKE !== "1")(
  "REAL PROVIDER SMOKE — OpenAI (opt-in)",
  () => {
    it.skipIf(!process.env.LLM_API_KEY)(
      "runs turn 1 → tool → observation → turn 2 → final answer against the real API",
      async () => {
        const effect = await startServer((_req, res) => {
          res.statusCode = 200;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ city: "Rome", temperature_c: 21, observed: "REAL_PROVIDER_OBS" }));
        });
        try {
          const backend = newBackend();
          const { client, agentId } = await createAgent(backend, ALICE, {
            name: "Real Provider Smoke",
            tools: [{ toolId: "http_api", toolName: "HTTP API" }],
            mode: "read-create",
            instructions:
              "Call the HTTP API tool once with the URL you are given, then answer with the observation.",
          });
          await client.mutation(api.settings.save, {
            llmProvider: "openai",
            llmBaseUrl: "https://api.openai.com/v1",
            llmModel: "gpt-4o-mini",
            llmApiKey: process.env.LLM_API_KEY,
            llmMode: "live",
          });

          const result = await client.action(api.runtime.executeAgent, {
            agentId,
            input: `Fetch ${effect.origin}/weather with the HTTP tool and report the temperature.`,
          });

          expect(result.status).toBe("completed");
          expect(result.mode).toBe("live");
          expect(result.usedTools).toContain("http_api");
          expect(effect.requests).toHaveLength(1);
          expect(result.finalOutput.length).toBeGreaterThan(0);
        } finally {
          await effect.close();
        }
      },
    );
  },
);
