// ── AgentAIer: shared verification harness (tests only) ──────────────────────
//
// Backend, scripted LLM provider, local effect/redirect/notification servers and
// the agent fixture the P0.5–P0.8 suites build on. Not a `*.test.ts` file, so it
// is never collected as a suite by itself; it contains no fixture data that
// looks like a credential.

import { convexTest } from "convex-test";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import schema from "../../convex/schema";
import { api } from "../../convex/_generated/api";

export const ALICE = { subject: "user_alice|session_alice" };
export const BOB = { subject: "user_bob|session_bob" };

export const modules = import.meta.glob("../../convex/**/*.*s");

export function newBackend() {
  return convexTest(schema, modules);
}

export type Backend = ReturnType<typeof newBackend>;
export type Client = ReturnType<Backend["withIdentity"]>;

// ── Local HTTP server with full request recording ────────────────────────────

export interface RecordedRequest {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

export interface TestServer {
  /** `http://127.0.0.1:<port>` */
  origin: string;
  host: string;
  port: number;
  url: (path?: string) => string;
  hits: number;
  requests: RecordedRequest[];
  close: () => Promise<void>;
}

export type ServerHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  body: string,
) => void;

/** Start a real HTTP server on loopback and record every request it receives. */
export async function startServer(handler: ServerHandler): Promise<TestServer> {
  const state = { hits: 0 };
  const requests: RecordedRequest[] = [];

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => {
      raw += chunk.toString();
    });
    req.on("end", () => {
      state.hits += 1;
      requests.push({
        method: String(req.method ?? "GET"),
        path: String(req.url ?? "/"),
        headers: req.headers as Record<string, string | string[] | undefined>,
        body: raw,
      });
      handler(req, res, raw);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;

  return {
    origin: `http://127.0.0.1:${port}`,
    host: "127.0.0.1",
    port,
    url: (path = "/") => `http://127.0.0.1:${port}${path}`,
    get hits() {
      return state.hits;
    },
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** Server that always answers with the same JSON payload. */
export async function startJsonServer(payload: unknown): Promise<TestServer> {
  return await startServer((_req, res) => {
    res.statusCode = 200;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(payload));
  });
}

/** Server that answers one redirect to `location`. */
export async function startRedirectServer(
  location: string,
  status = 302,
): Promise<TestServer> {
  return await startServer((_req, res) => {
    res.statusCode = status;
    res.setHeader("location", location);
    res.end("");
  });
}

// ── Scripted LLM provider ────────────────────────────────────────────────────

export interface FakeProvider {
  baseUrl: string;
  requests: Array<{ messages: Array<{ role: string; content: string }>; authorization: string | null }>;
  close: () => Promise<void>;
}

/** An OpenAI-compatible endpoint that answers with the given turns, in order. */
export async function startProvider(replies: string[]): Promise<FakeProvider> {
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
        authorization: (req.headers.authorization as string | undefined) ?? null,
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

// ── Agent fixture ────────────────────────────────────────────────────────────

export interface AgentSpecOptions {
  name: string;
  tools: Array<{ toolId: string; toolName: string }>;
  mode: "read-only" | "read-create" | "read-modify" | "full-access";
  requiresApproval?: string[];
  instructions?: string;
}

export function specification(opts: AgentSpecOptions) {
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

export async function createAgent(
  backend: Backend,
  identity: typeof ALICE,
  opts: AgentSpecOptions,
) {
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
 * (Only already-fired timers can be awaited, so a real macrotask is yielded
 * first; repeated rounds make it deterministic without faking the clock.)
 */
export async function drainScheduled(backend: Backend, rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    await backend.finishInProgressScheduledFunctions();
  }
}

/** Configure the scripted provider as a Live Mode LLM. */
export async function useLiveProvider(client: Client, baseUrl: string, apiKey = "sk-test-harness") {
  await client.mutation(api.settings.save, {
    llmProvider: "openai-compatible",
    llmBaseUrl: baseUrl,
    llmModel: "gpt-4o-mini",
    llmApiKey: apiKey,
    llmMode: "live",
  });
}

// ── Environment helpers ──────────────────────────────────────────────────────

export const LLM_ENV_KEYS = [
  "LLM_API_KEY",
  "LLM_API_URL",
  "LLM_MODEL",
  "LLM_PROVIDER",
  "LLM_TIMEOUT_MS",
];

/** Snapshot the LLM environment, returning a restore function. */
export function clearLlmEnv(): () => void {
  const saved: Record<string, string | undefined> = {};
  for (const key of LLM_ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  return () => {
    for (const key of LLM_ENV_KEYS) {
      const value = saved[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

/**
 * Set environment variables for the duration of `run` and restore them after,
 * so a test can never leak its policy into another one.
 */
export async function withEnv(
  vars: Record<string, string | undefined>,
  run: () => Promise<void>,
): Promise<void> {
  const saved: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(vars)) {
    saved[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    await run();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}
