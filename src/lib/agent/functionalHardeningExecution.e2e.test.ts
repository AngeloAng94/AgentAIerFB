/// <reference types="vite/client" />

/**
 * AgentAIer — FUNCTIONAL HARDENING regression suite (TASK B, part 2).
 *
 *   • FSA-04 — cancellation really stops a run: no further model turn, no tool
 *              side effect, and a cancelled execution can never become
 *              `completed`, at any checkpoint of the loop.
 *   • FSA-10 — the Test Lab lifecycle: an execution id is returned immediately,
 *              the run is observable while it runs, steps appear as persisted,
 *              and cancel works from the id before the run settles.
 *
 * Determinism: the scripted provider is GATED — the test decides when each
 * model turn gets its response, so "cancel while the model call is in flight"
 * is a real interleaving, not a timing guess. Every run asserts on observable
 * effects (HTTP hits on a local tool server, persisted status/steps).
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { api, internal } from "../../convex/_generated/api";
import {
  ALICE,
  BOB,
  clearLlmEnv,
  createAgent,
  drainScheduled,
  newBackend,
  startProvider,
  startServer,
  useLiveProvider,
} from "./harness";

let restoreEnv: () => void;
const savedPrivate = process.env.AGENT_HTTP_ALLOW_PRIVATE;

beforeAll(() => {
  restoreEnv = clearLlmEnv();
  // The local scripted provider + tool server live on loopback; the SSRF suite
  // proves the deny-by-default behaviour of the same guard.
  process.env.AGENT_HTTP_ALLOW_PRIVATE = "1";
});

afterAll(() => {
  restoreEnv();
  if (savedPrivate === undefined) delete process.env.AGENT_HTTP_ALLOW_PRIVATE;
  else process.env.AGENT_HTTP_ALLOW_PRIVATE = savedPrivate;
});

const SIDE_EFFECT = "SIDE_EFFECT_9317";

// ── Gated scripted provider ──────────────────────────────────────────────────

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

interface GatedProvider {
  baseUrl: string;
  requests: Array<{ messages: Array<{ role: string; content: string }> }>;
  /** Resolves when the Nth (0-based) model request has been received. */
  waitForRequest: (index: number) => Promise<void>;
  /** Lets the provider answer the Nth request. */
  release: (index: number) => void;
  close: () => Promise<void>;
}

async function startGatedProvider(script: string[]): Promise<GatedProvider> {
  const requests: GatedProvider["requests"] = [];
  const arrived = script.map(() => deferred());
  const gates = script.map(() => deferred());

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => {
      raw += chunk.toString();
    });
    req.on("end", () => {
      const index = Math.min(requests.length, script.length - 1);
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      requests.push({
        messages: ((body.messages as Array<{ role: string; content: string }>) ?? []).map((m) => ({
          role: String(m.role),
          content: String(m.content ?? ""),
        })),
      });
      arrived[index].resolve();
      void gates[index].promise.then(() => {
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            choices: [{ index: 0, message: { role: "assistant", content: script[index] } }],
            usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
          }),
        );
      });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    waitForRequest: (index) => arrived[index].promise,
    release: (index) => gates[index].resolve(),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** Fail fast (with a clear message) instead of hanging on a deadlock. */
async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out: ${label}`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}


function toolCallTo(url: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    reasoning: "Reach the endpoint",
    toolId: "http_api",
    toolInput: { method: "GET", url },
    ...extra,
  });
}

const FINAL = JSON.stringify({ reasoning: "Done", finalOutput: "finished" });

// ─────────────────────────────────────────────────────────────────────────────
// FSA-04 — real execution cancellation
// ─────────────────────────────────────────────────────────────────────────────
describe("FSA-04 — cancellation stops the loop and is terminal", () => {
  it("cancel BEFORE the first model call: no model turn ever happens", async () => {
    const provider = await startGatedProvider([FINAL]);
    const backend = newBackend();
    const alice = backend.withIdentity(ALICE);
    const { agentId } = await createAgent(backend, ALICE, {
      name: "Cancel First",
      tools: [],
      mode: "read-only",
    });
    await useLiveProvider(alice, provider.baseUrl);

    try {
      const started = await alice.action(api.runtime.startExecution, {
        agentId,
        input: "go",
      });

      await alice.action(api.runtime.cancelExecution, { executionId: started.executionId });
      await drainScheduled(backend, 6);

      expect(provider.requests).toHaveLength(0);
      const settled = await alice.query(api.executions.get, {
        executionId: started.executionId,
      });
      expect(settled?.status).toBe("cancelled");
      expect(
        settled?.steps.filter((s) => s.type === "reasoning" || s.type === "tool_call"),
      ).toHaveLength(0);
    } finally {
      await provider.close();
    }
  });

  it("cancel WHILE the model call is in flight: the tool never executes", async () => {
    const effect = await startServer((_req, res) => {
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ value: SIDE_EFFECT }));
    });
    const provider = await startGatedProvider([toolCallTo(effect.url("/hooked")), FINAL]);

    const backend = newBackend();
    const alice = backend.withIdentity(ALICE);
    const { agentId } = await createAgent(backend, ALICE, {
      name: "Cancel In Flight",
      tools: [{ toolId: "http_api", toolName: "HTTP API" }],
      mode: "read-create",
    });
    await useLiveProvider(alice, provider.baseUrl);

    try {
      const started = await alice.action(api.runtime.startExecution, {
        agentId,
        input: "reach out",
      });
      const draining = drainScheduled(backend, 20);

      await withTimeout(
        provider.waitForRequest(0),
        3000,
        "the provider never received the model call",
      );
      // The Test Lab can observe the run while it is running (FSA-10) …
      expect(await alice.query(api.executions.status, { executionId: started.executionId })).toBe(
        "running",
      );

      // … and the cancellation lands WHILE the model call is in flight.
      await withTimeout(
        alice.action(api.runtime.cancelExecution, { executionId: started.executionId }),
        3000,
        "cancelExecution while a run is in flight",
      );
      provider.release(0);
      await draining;

      // No tool side effect, no second model turn, terminally cancelled.
      expect(effect.hits).toBe(0);
      expect(provider.requests).toHaveLength(1);
      const settled = await alice.query(api.executions.get, {
        executionId: started.executionId,
      });
      expect(settled?.status).toBe("cancelled");
      expect(settled?.steps.some((s) => s.type === "tool_call")).toBe(false);
    } finally {
      provider.release(0);
      await provider.close();
      await effect.close();
    }
  });

  it("completeExecution can never resurrect a cancelled run", async () => {
    const provider = await startGatedProvider([FINAL]);
    const backend = newBackend();
    const alice = backend.withIdentity(ALICE);
    const { agentId } = await createAgent(backend, ALICE, {
      name: "No Resurrection",
      tools: [],
      mode: "read-only",
    });
    await useLiveProvider(alice, provider.baseUrl);

    try {
      const started = await alice.action(api.runtime.startExecution, { agentId, input: "go" });
      await alice.action(api.runtime.cancelExecution, { executionId: started.executionId });

      const cancelled = await alice.query(api.executions.get, {
        executionId: started.executionId,
      });
      expect(cancelled?.status).toBe("cancelled");

      // The engine's own completion write (what the loop performs at the end)
      // must be a NO-OP on a settled run — this is what makes cancel stick.
      await alice.mutation(internal.enginePersistence.completeExecution, {
        userId: String(cancelled!.userId),
        executionId: started.executionId,
        status: "completed",
        output: "RESURRECTED",
      });

      const after = await alice.query(api.executions.get, {
        executionId: started.executionId,
      });
      expect(after?.status).toBe("cancelled");
      expect(after?.output).not.toBe("RESURRECTED");

      await drainScheduled(backend, 3);
      const settled = await alice.query(api.executions.get, {
        executionId: started.executionId,
      });
      expect(settled?.status).toBe("cancelled");
    } finally {
      await provider.close();
    }
  });

  it("approval/resume after cancellation never executes the approved tool", async () => {
    const effect = await startServer((_req, res) => {
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ value: SIDE_EFFECT }));
    });
    // An immediately-responding provider: this scenario is about the gate, not
    // about interleaving a cancel into a model call.
    const provider = await startProvider([
      toolCallTo(effect.url("/gated"), { requiresApproval: true }),
      FINAL,
    ]);

    const backend = newBackend();
    const alice = backend.withIdentity(ALICE);
    const { agentId } = await createAgent(backend, ALICE, {
      name: "Cancel At Gate",
      tools: [{ toolId: "http_api", toolName: "HTTP API" }],
      mode: "read-create",
      requiresApproval: ["HTTP API"],
    });
    await useLiveProvider(alice, provider.baseUrl);

    try {
      const paused = await alice.action(api.runtime.executeAgent, {
        agentId,
        input: "do the gated thing",
      });
      expect(paused.status).toBe("waiting_approval");
      const executionId = paused.executionId;

      await alice.action(api.runtime.cancelExecution, { executionId });
      expect((await alice.query(api.executions.get, { executionId }))?.status).toBe("cancelled");

      await expect(
        alice.action(api.runtime.resumeAfterApproval, { executionId, approved: true }),
      ).rejects.toThrow(/not waiting for approval/i);
      expect(effect.hits).toBe(0);
    } finally {
      await provider.close();
      await effect.close();
    }
  });

  it("a SCHEDULER-triggered run respects cancellation too", async () => {
    const effect = await startServer((_req, res) => {
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ value: SIDE_EFFECT }));
    });
    const provider = await startGatedProvider([toolCallTo(effect.url("/scheduled")), FINAL]);

    const backend = newBackend();
    const alice = backend.withIdentity(ALICE);
    const { agentId } = await createAgent(backend, ALICE, {
      name: "Cancel Scheduled",
      tools: [{ toolId: "http_api", toolName: "HTTP API" }],
      mode: "read-create",
    });
    await useLiveProvider(alice, provider.baseUrl);

    try {
      const created = await alice.mutation(api.schedules.create, {
        agentId,
        name: "Live recurring run",
        cadence: { kind: "minutes", every: 15 },
        input: "reach out on schedule",
        mode: "live",
      });

      const tick = await backend.mutation(internal.schedules.tick, { now: created.nextRunAt });
      expect(tick.fired).toBe(1);

      const draining = drainScheduled(backend, 20);
      await withTimeout(
        provider.waitForRequest(0),
        3000,
        "the scheduled run never reached the provider",
      );

      const running = await backend.run(async (ctx) =>
        ctx.db.query("executions").first(),
      );
      expect(running?.status).toBe("running");
      await withTimeout(
        alice.action(api.runtime.cancelExecution, { executionId: running!._id }),
        3000,
        "cancelling a scheduled run",
      );
      provider.release(0);
      await draining;

      expect(effect.hits).toBe(0);
      const settled = await alice.query(api.executions.get, { executionId: running!._id });
      expect(settled?.status).toBe("cancelled");
    } finally {
      provider.release(0);
      await provider.close();
      await effect.close();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// FSA-10 — Test Lab live execution lifecycle (start → subscribe → cancel)
// ─────────────────────────────────────────────────────────────────────────────
describe("FSA-10 — start/subscribe/cancel lifecycle", () => {
  it("returns the execution id immediately, streams the steps, and stays cancellable", async () => {
    const effect = await startServer((_req, res) => {
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ value: SIDE_EFFECT }));
    });
    const provider = await startGatedProvider([toolCallTo(effect.url("/live")), FINAL]);

    const backend = newBackend();
    const alice = backend.withIdentity(ALICE);
    const { agentId } = await createAgent(backend, ALICE, {
      name: "Live Lifecycle",
      tools: [{ toolId: "http_api", toolName: "HTTP API" }],
      mode: "read-create",
    });
    await useLiveProvider(alice, provider.baseUrl);

    try {
      const started = await alice.action(api.runtime.startExecution, {
        agentId,
        input: "hello",
      });
      expect(started.executionId).toBeTruthy();

      // The record exists BEFORE the run has done any work — the UI can
      // subscribe instead of waiting for a synchronous action to return.
      const queued = await alice.query(api.executions.get, {
        executionId: started.executionId,
      });
      expect(queued).not.toBeNull();
      expect(["running", "queued"]).toContain(String(queued!.status));
      expect(queued?.input).toBe("hello");
      expect(await alice.query(api.executions.status, { executionId: started.executionId })).toBe(
        "running",
      );

      const draining = drainScheduled(backend, 20);
      await withTimeout(provider.waitForRequest(0), 3000, "provider never received the run");
      // Cancel is available while the run is still cancellable (FSA-10).
      expect(await alice.query(api.executions.status, { executionId: started.executionId })).toBe(
        "running",
      );
      provider.release(0);

      // … and the persisted trace is observable WHILE the run is still running:
      // the tool_call step is already in the record before the run settles.
      await withTimeout(provider.waitForRequest(1), 3000, "provider never got the 2nd turn");
      const midRun = await alice.query(api.executions.get, {
        executionId: started.executionId,
      });
      expect(midRun?.status).toBe("running");
      expect(midRun!.steps.some((s) => s.type === "tool_call")).toBe(true);
      provider.release(1);
      await draining;

      // Terminal state is stable and the trace/steps were persisted.
      const settled = await alice.query(api.executions.get, {
        executionId: started.executionId,
      });
      expect(settled?.status).toBe("completed");
      expect(settled!.steps.length).toBeGreaterThan(0);
      expect(settled!.steps.some((s) => s.type === "tool_call")).toBe(true);

      // A settled run cannot be cancelled again (stable terminal state).
      await expect(
        alice.action(api.runtime.cancelExecution, { executionId: started.executionId }),
      ).rejects.toThrow(/already finished/i);
    } finally {
      provider.release(0);
      provider.release(1);
      await provider.close();
      await effect.close();
    }
  });

  it("refuses invalid starts without creating a record", async () => {
    const backend = newBackend();
    const alice = backend.withIdentity(ALICE);
    const bob = backend.withIdentity(BOB);
    const { agentId } = await createAgent(backend, ALICE, {
      name: "Start Guards",
      tools: [],
      mode: "read-only",
    });

    // Empty input.
    await expect(
      alice.action(api.runtime.startExecution, { agentId, input: "   " }),
    ).rejects.toThrow(/INPUT_REQUIRED/);

    // A foreign agent cannot be started (and does not leak its existence).
    await expect(
      bob.action(api.runtime.startExecution, { agentId, input: "x" }),
    ).rejects.toThrow(/NOT_FOUND/);

    // No execution record was created by either refusal.
    const executions = await backend.run(async (ctx) => ctx.db.query("executions").collect());
    expect(executions).toHaveLength(0);
  });

  it("a cancelled run stays cancelled as the loop unwinds", async () => {
    const provider = await startGatedProvider([FINAL]);
    const backend = newBackend();
    const alice = backend.withIdentity(ALICE);
    const { agentId } = await createAgent(backend, ALICE, {
      name: "Stable Terminal",
      tools: [],
      mode: "read-only",
    });
    await useLiveProvider(alice, provider.baseUrl);

    try {
      const started = await alice.action(api.runtime.startExecution, { agentId, input: "go" });
      await alice.action(api.runtime.cancelExecution, { executionId: started.executionId });
      // Several drain rounds: the scheduled run finishes AFTER the cancel.
      await drainScheduled(backend, 8);

      const settled = await alice.query(api.executions.get, {
        executionId: started.executionId,
      });
      expect(settled?.status).toBe("cancelled");
      // The persisted output records the coded cancellation, never a fake success.
      expect(String(settled?.output ?? "")).toMatch(/EXECUTION_CANCELLED|Cancelled/i);
      expect(String(settled?.output ?? "")).not.toMatch(/finished/i);
    } finally {
      await provider.close();
    }
  });
});
