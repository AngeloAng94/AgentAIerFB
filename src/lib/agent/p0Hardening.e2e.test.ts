/// <reference types="vite/client" />

/**
 * AgentAIer — P0.3 (approval idempotency) and P0.4 (real scheduler).
 *
 * Everything here runs the real Convex functions against an in-process backend:
 * the same runtime, the same approvals model and the same schedule records the
 * product uses. The assertions are about observable effects, not internals:
 *
 *   • an approved tool can only produce ONE side effect, no matter how many
 *     approvals arrive (concurrent, retried or repeated);
 *   • a due schedule really runs the agent, and a schedule that is not due (or
 *     is disabled) really does not.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { convexTest } from "convex-test";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import schema from "../../convex/schema";
import { api, internal } from "../../convex/_generated/api";
import { nextRunAt } from "../../convex/schema";
import { parseCadence } from "../../convex/schedules";

const modules = import.meta.glob("../../convex/**/*.*s");

const ALICE = { subject: "user_alice|session_alice" };
const BOB = { subject: "user_bob|session_bob" };

const GATED = "GATED_SIDE_EFFECT_3164";

const LLM_ENV_KEYS = ["LLM_API_KEY", "LLM_API_URL", "LLM_MODEL", "LLM_PROVIDER", "LLM_TIMEOUT_MS"];
const savedEnv: Record<string, string | undefined> = {};

beforeAll(() => {
  for (const key of LLM_ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  // These tests call their OWN trusted loopback tool server; the SSRF suite
  // proves the deny-by-default behaviour of the same guard.
  process.env.AGENT_HTTP_ALLOW_PRIVATE = "1";
});

afterAll(() => {
  for (const key of LLM_ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

// ── Local LLM provider (scripted turns) ──────────────────────────────────────
interface FakeProvider {
  baseUrl: string;
  requests: Array<{ messages: Array<{ role: string; content: string }> }>;
  close: () => Promise<void>;
}

async function startProvider(replies: string[]): Promise<FakeProvider> {
  const requests: FakeProvider["requests"] = [];

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => {
      raw += chunk.toString();
    });
    req.on("end", () => {
      const index = requests.length;
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      requests.push({
        messages: ((body.messages as Array<{ role: string; content: string }>) ?? []).map((m) => ({
          role: String(m.role),
          content: String(m.content ?? ""),
        })),
      });
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: replies[Math.min(index, replies.length - 1)] },
            },
          ],
          usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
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

// ── Local tool server with a real side effect ────────────────────────────────
interface EffectServer {
  url: string;
  hits: number;
  close: () => Promise<void>;
}

async function startEffectServer(): Promise<EffectServer> {
  const state = { hits: 0 };
  const server = createServer((_req: IncomingMessage, res: ServerResponse) => {
    state.hits += 1;
    res.statusCode = 200;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ value: GATED }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;

  return {
    url: `http://127.0.0.1:${port}/gated`,
    get hits() {
      return state.hits;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

// ── Agent fixture ────────────────────────────────────────────────────────────
interface AgentSpecOptions {
  name: string;
  tools: Array<{ toolId: string; toolName: string }>;
  mode: "read-only" | "read-create";
  requiresApproval?: string[];
  instructions?: string;
}

function specification(opts: AgentSpecOptions) {
  return {
    name: opts.name,
    description: "Hardening fixture agent",
    goal: "Perform the requested step with the declared tools",
    role: "assistant",
    instructions: opts.instructions ?? "Use the declared tools when needed, then answer.",
    domain: "Verification",
    version: 1,
    model: { provider: "openai", name: "gpt-4o", temperature: 0, maxTokens: 1024 },
    tools: opts.tools.map((tool) => ({ ...tool, enabled: true })),
    knowledge: [],
    memory: { type: "short-term", description: "Within one execution" },
    workflow: [
      { id: "step_1", type: "input", name: "Receive request" },
      { id: "step_2", type: "output", name: "Report" },
    ],
    triggers: [{ type: "manual", config: "Test" }],
    output: { format: "text", description: "Report" },
    permissions: { mode: opts.mode, requiresApproval: opts.requiresApproval ?? [] },
    guardrails: ["Never invent data"],
    approvalRules: opts.requiresApproval ?? [],
    humanApproval: (opts.requiresApproval ?? []).length > 0,
    status: "draft",
  };
}

function newBackend() {
  return convexTest(schema, modules);
}

type Backend = ReturnType<typeof newBackend>;
type Client = ReturnType<Backend["withIdentity"]>;

async function createAgent(backend: Backend, identity: typeof ALICE, opts: AgentSpecOptions) {
  const client = backend.withIdentity(identity);
  const spec = specification(opts);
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
  return { client, agentId, spec };
}

/**
 * Wait for the functions the runtime scheduled with `ctx.scheduler.runAfter(0)`.
 *
 * The scheduler fires on the next macrotask, so a short real macrotask is
 * yielded first; `finishInProgressScheduledFunctions` then awaits the scheduled
 * function itself. Repeated a few times, this is deterministic and still does
 * not fake the clock the runtime uses.
 */
async function drainScheduled(backend: Backend, rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    await backend.finishInProgressScheduledFunctions();
  }
}

async function useLiveProvider(client: Client, baseUrl: string) {
  await client.mutation(api.settings.save, {
    llmProvider: "openai-compatible",
    llmBaseUrl: baseUrl,
    llmModel: "gpt-4o-mini",
    llmApiKey: "sk-test-hardening",
    llmMode: "live",
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// P0.3 — APPROVAL IDEMPOTENCY: at most one execution of an approved tool
// ─────────────────────────────────────────────────────────────────────────────
describe("P0.3 — approval idempotency", () => {
  it("executes the approved tool exactly once under concurrent approvals", async () => {
    const effect = await startEffectServer();
    const provider = await startProvider([
      JSON.stringify({
        reasoning: "Perform the gated action",
        toolId: "http_api",
        toolInput: { method: "GET", url: effect.url },
        requiresApproval: true,
      }),
      JSON.stringify({ reasoning: "Done", finalOutput: `Observed ${GATED}` }),
    ]);

    const backend = newBackend();
    const { client, agentId } = await createAgent(backend, ALICE, {
      name: "Gated Runner",
      tools: [{ toolId: "http_api", toolName: "HTTP API" }],
      mode: "read-create",
      requiresApproval: ["HTTP API"],
    });
    await useLiveProvider(client, provider.baseUrl);

    try {
      const paused = await client.action(api.runtime.executeAgent, {
        agentId,
        input: "Do the gated action.",
      });
      expect(paused.status).toBe("waiting_approval");
      expect(effect.hits).toBe(0); // nothing ran before approval

      // Three SIMULTANEOUS approvals of the same gate.
      const settled = await Promise.allSettled([
        client.action(api.runtime.resumeAfterApproval, { executionId: paused.executionId, approved: true }),
        client.action(api.runtime.resumeAfterApproval, { executionId: paused.executionId, approved: true }),
        client.action(api.runtime.resumeAfterApproval, { executionId: paused.executionId, approved: true }),
      ]);

      // No approval fails with an already-decided error (the claim serializes them).
      expect(settled.filter((s) => s.status === "rejected")).toHaveLength(0);
      // EXACTLY ONE real side effect.
      expect(effect.hits).toBe(1);

      const execution = await client.query(api.executions.get, { executionId: paused.executionId });
      expect(execution?.status).toBe("completed");
      expect(execution?.steps.filter((s) => s.type === "approval")).toHaveLength(1);
      const decided = await client.query(api.approvals.listByExecution, {
        executionId: paused.executionId,
      });
      expect(decided).toHaveLength(1);
      expect(decided[0].status).toBe("approved");

      // A retried / duplicate approval AFTER completion is idempotent too.
      const replay = await client.action(api.runtime.resumeAfterApproval, {
        executionId: paused.executionId,
        approved: true,
      });
      expect(replay.status).toBe("completed");
      expect((replay as { duplicate?: boolean }).duplicate).toBe(true);
      expect(effect.hits).toBe(1); // still exactly one side effect
    } finally {
      await provider.close();
      await effect.close();
    }
  });

  it("never re-executes after a rejection, and refuses an unrelated resume", async () => {
    const effect = await startEffectServer();
    const provider = await startProvider([
      JSON.stringify({
        reasoning: "Perform the gated action",
        toolId: "http_api",
        toolInput: { method: "GET", url: effect.url },
        requiresApproval: true,
      }),
    ]);

    const backend = newBackend();
    const { client, agentId } = await createAgent(backend, ALICE, {
      name: "Rejected Runner",
      tools: [{ toolId: "http_api", toolName: "HTTP API" }],
      mode: "read-create",
      requiresApproval: ["HTTP API"],
    });
    await useLiveProvider(client, provider.baseUrl);

    try {
      const paused = await client.action(api.runtime.executeAgent, {
        agentId,
        input: "Do the gated action.",
      });
      expect(paused.status).toBe("waiting_approval");

      const rejected = await client.action(api.runtime.resumeAfterApproval, {
        executionId: paused.executionId,
        approved: false,
      });
      expect(rejected.status).toBe("cancelled");

      // Approving a cancelled run must not execute anything.
      await expect(
        client.action(api.runtime.resumeAfterApproval, {
          executionId: paused.executionId,
          approved: true,
        }),
      ).rejects.toThrow(/not waiting for approval/i);
      expect(effect.hits).toBe(0);
    } finally {
      await provider.close();
      await effect.close();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// P0.4 — REAL SCHEDULER
// ─────────────────────────────────────────────────────────────────────────────
describe("P0.4 — scheduler", () => {
  it("parses only supported cadences and computes deterministic next runs", () => {
    expect(parseCadence("every 15 minutes")).toEqual({ kind: "minutes", every: 15 });
    expect(parseCadence("hourly")).toEqual({ kind: "minutes", every: 60 });
    expect(parseCadence("daily 08:30")).toEqual({ kind: "daily", hour: 8, minute: 30 });
    expect(parseCadence("0 8 * * *")).toEqual({ kind: "daily", hour: 8, minute: 0 });
    // Unsupported expressions are refused instead of silently guessed.
    expect(parseCadence("whenever it feels right")).toBeNull();
    expect(parseCadence("every 99 hours")).toBeNull();

    const from = Date.UTC(2026, 0, 15, 9, 45, 0);
    expect(nextRunAt({ kind: "minutes", every: 15 }, from)).toBe(from + 15 * 60_000);
    expect(nextRunAt({ kind: "daily", hour: 8, minute: 0 }, from)).toBe(
      Date.UTC(2026, 0, 16, 8, 0, 0),
    );
  });

  it("fires only due, enabled schedules and runs the agent through the SAME runtime", async () => {
    const backend = newBackend();
    const client = backend.withIdentity(ALICE);
    const { agentId } = await createAgent(backend, ALICE, {
      name: "Scheduled Reporter",
      tools: [{ toolId: "web_search", toolName: "Web Search" }],
      mode: "read-only",
    });

    const created = await client.mutation(api.schedules.create, {
      agentId,
      name: "Quarter-hourly report",
      cadence: { kind: "minutes", every: 15 },
      input: "Produce the scheduled report.",
      mode: "demo",
    });
    const firstRun = created.nextRunAt;
    expect(firstRun).toBeGreaterThan(Date.now());

    // Not due yet → nothing fires.
    const early = await backend.mutation(internal.schedules.tick, { now: firstRun - 1 });
    expect(early.fired).toBe(0);

    // Due → claimed and handed to the real runtime.
    const due = await backend.mutation(internal.schedules.tick, { now: firstRun });
    expect(due.fired).toBe(1);
    await drainScheduled(backend);

    const afterFire = await client.query(api.schedules.get, { scheduleId: created.scheduleId });
    expect(afterFire?.runCount).toBe(1);
    expect(afterFire?.lastRunAt).toBe(firstRun);
    expect(afterFire?.lastStatus).toBe("completed");
    expect(afterFire?.lastExecutionId).toBeDefined();
    // The occurrence is claimed BEFORE the run, so the next run is already set.
    expect(afterFire?.nextRunAt).toBe(firstRun + 15 * 60_000);

    // The scheduled run really executed the agent (same runtime, real trace).
    const execution = await client.query(api.executions.get, {
      executionId: afterFire!.lastExecutionId!,
    });
    expect(execution?.origin).toBe("schedule");
    expect(execution?.status).toBe("completed");
    expect(execution?.input).toBe("Produce the scheduled report.");
    expect(execution?.agentVersion).toBe(1);
    expect(execution?.steps.length).toBeGreaterThan(0);
    expect(String(execution?.output ?? "").length).toBeGreaterThan(0);

    // The same instant can never fire twice (no duplicate execution).
    const replayed = await backend.mutation(internal.schedules.tick, { now: firstRun });
    expect(replayed.fired).toBe(0);
    await drainScheduled(backend);
    expect(await client.query(api.executions.listByUser, {})).toHaveLength(1);

    // A disabled schedule never fires, even when it is overdue.
    await client.mutation(api.schedules.setEnabled, { scheduleId: created.scheduleId, enabled: false });
    const disabled = await backend.mutation(internal.schedules.tick, { now: firstRun + 10 * 60_000 });
    expect(disabled.fired).toBe(0);
    await drainScheduled(backend);
    expect(await client.query(api.executions.listByUser, {})).toHaveLength(1);
  });

  it("creates schedules for sessionless runs only for the verified owner", async () => {
    const backend = newBackend();
    const client = backend.withIdentity(ALICE);
    const { agentId } = await createAgent(backend, ALICE, {
      name: "Deployment Reporter",
      tools: [{ toolId: "web_search", toolName: "Web Search" }],
      mode: "read-only",
    });

    // The owner is resolved from the verified API key before this gateway runs:
    // a different owner can never schedule this agent.
    await expect(
      backend.mutation(internal.schedules.createForOwner, {
        userId: "user_bob",
        agentId,
        schedule: "every 20 minutes",
        task: "Bob's run",
        mode: "demo",
      }),
    ).rejects.toThrow(/NOT_FOUND/);

    const created = await backend.mutation(internal.schedules.createForOwner, {
      userId: "user_alice",
      agentId,
      schedule: "every 20 minutes",
      task: "Owned recurring run",
      mode: "demo",
    });
    expect(created.nextRunAt).toBeGreaterThan(Date.now());

    const schedules = await client.query(api.schedules.listByAgent, { agentId });
    expect(schedules).toHaveLength(1);
    expect(schedules[0].cadence).toEqual({ kind: "minutes", every: 20 });

    // An unsupported expression is refused, never guessed.
    await expect(
      backend.mutation(internal.schedules.createForOwner, {
        userId: "user_alice",
        agentId,
        schedule: "whenever it feels right",
        task: "Nope",
        mode: "demo",
      }),
    ).rejects.toThrow(/SCHEDULER_INVALID_SCHEDULE/);
  });

  it("keeps schedules private to their owner", async () => {
    const backend = newBackend();
    const alice = backend.withIdentity(ALICE);
    const bob = backend.withIdentity(BOB);
    const { agentId } = await createAgent(backend, ALICE, {
      name: "Private Reporter",
      tools: [{ toolId: "web_search", toolName: "Web Search" }],
      mode: "read-only",
    });

    const created = await alice.mutation(api.schedules.create, {
      agentId,
      name: "Private schedule",
      cadence: { kind: "minutes", every: 30 },
      input: "Private run.",
      mode: "demo",
    });

    expect(await bob.query(api.schedules.listByUser, {})).toHaveLength(0);
    expect(await bob.query(api.schedules.get, { scheduleId: created.scheduleId })).toBeNull();
    await expect(
      bob.mutation(api.schedules.setEnabled, { scheduleId: created.scheduleId, enabled: false }),
    ).rejects.toThrow(/NOT_FOUND/);
    await expect(
      bob.mutation(api.schedules.remove, { scheduleId: created.scheduleId }),
    ).rejects.toThrow(/NOT_FOUND/);
    // Bob cannot schedule Alice's agent either.
    await expect(
      bob.mutation(api.schedules.create, {
        agentId,
        name: "Hijack",
        cadence: { kind: "minutes", every: 5 },
        input: "Hijacked run.",
        mode: "demo",
      }),
    ).rejects.toThrow(/NOT_FOUND/);

    // Alice still owns exactly one intact schedule.
    const aliceSchedules = await alice.query(api.schedules.listByAgent, { agentId });
    expect(aliceSchedules).toHaveLength(1);
    expect(aliceSchedules[0].enabled).toBe(true);
  });

  it("turns the Scheduler tool into a real schedule that the cron then fires", async () => {
    const provider = await startProvider([
      JSON.stringify({
        reasoning: "Schedule the recurring audit",
        toolId: "scheduler",
        toolInput: { schedule: "every 30 minutes", task: "Re-run the audit" },
        requiresApproval: false,
      }),
      JSON.stringify({ reasoning: "Scheduled", finalOutput: "The audit is scheduled." }),
    ]);

    const backend = newBackend();
    const { client, agentId } = await createAgent(backend, ALICE, {
      name: "Scheduling Agent",
      tools: [{ toolId: "scheduler", toolName: "Scheduler" }],
      mode: "read-only",
      instructions: "Use the Scheduler tool to plan recurring work, then report.",
    });
    await useLiveProvider(client, provider.baseUrl);

    try {
      const result = await client.action(api.runtime.executeAgent, {
        agentId,
        input: "Schedule the recurring audit.",
      });
      // The Scheduler tool creates REAL recurring work, so it is gated by
      // default: nothing is persisted until a human approves it.
      expect(result.status).toBe("waiting_approval");
      expect(await client.query(api.schedules.listByAgent, { agentId })).toHaveLength(0);

      const approved = await client.action(api.runtime.resumeAfterApproval, {
        executionId: result.executionId,
        approved: true,
      });
      expect(approved.status).toBe("completed");

      // The tool call really produced a persisted schedule — not a note.
      const schedules = await client.query(api.schedules.listByAgent, { agentId });
      expect(schedules).toHaveLength(1);
      expect(schedules[0].cadence).toEqual({ kind: "minutes", every: 30 });
      expect(schedules[0].input).toBe("Re-run the audit");
      expect(schedules[0].enabled).toBe(true);

      const execution = await client.query(api.executions.get, { executionId: result.executionId });
      const toolStep = execution?.steps.find((s) => s.type === "tool_call");
      expect(String(toolStep?.output ?? "")).toContain("scheduled");

      // …and the cron's tick really runs that agent again.
      const fired = await backend.mutation(internal.schedules.tick, {
        now: schedules[0].nextRunAt,
      });
      expect(fired.fired).toBe(1);
      await drainScheduled(backend);

      const executions = await client.query(api.executions.listByAgent, { agentId });
      expect(executions).toHaveLength(2);
      const scheduledRun = executions.find((e) => e.origin === "schedule");
      expect(scheduledRun?.input).toBe("Re-run the audit");
      expect(scheduledRun?.status).toBe("completed");
    } finally {
      await provider.close();
    }
  });
});
