/// <reference types="vite/client" />

/**
 * Regression coverage for the first real Live end-to-end runtime issue.
 *
 * Scenario that failed: Live Mode + OpenAI/gpt-4o + a Web Research Agent whose
 * tool is `web_search`. The model repeatedly returned a NATIVE `web_search`
 * tool call with EMPTY arguments (`{}`); the executor refused it, the refusal
 * reached the model as "the tool produced no observation" (no reason, nothing to
 * correct), the model repeated the same invalid call, and the run was still
 * recorded as COMPLETED with an answer no tool result supported.
 *
 * These tests speak the real OpenAI wire protocol — `choices[0].message
 * .tool_calls` — which no other suite does, and pin every requirement:
 *
 *   A. the native declaration exposes the required `query` schema, and the REAL
 *      OpenAI provider is asked for strict structured tool calling;
 *   B. the OpenAI-COMPATIBLE abstraction is untouched (no invented `strict`);
 *   C. a native call with `{}` is rejected BEFORE execution, never reaches the
 *      executor, and is answered with a structured, actionable observation;
 *   D. the model corrects itself with `{ query }` and the real query reaches the
 *      web_search executor;
 *   E. repeated invalid calls NEVER produce a misleading successful execution.
 *
 * Nothing here hardcodes a specific query as a workaround: the query below is a
 * test fixture, and the production fix derives everything from the registry's
 * `inputSchema`.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { api } from "../../convex/_generated/api";
import { ALICE, createAgent, newBackend, startServer, useLiveProvider, type Client } from "./harness";

// ── Environment isolation ────────────────────────────────────────────────────
// The scripted provider is a loopback server, so the LLM address guard is opened
// explicitly for this file only; every LLM_* env override is cleared so the
// configured settings row is the single source of truth.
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

afterEach(() => {
  vi.unstubAllGlobals();
});

// ── A provider that speaks NATIVE OpenAI tool calling ────────────────────────

interface NativeTurn {
  /** Plain assistant text (a JSON plan, or the final answer). */
  content?: string | null;
  /** Native `tool_calls`, exactly as the OpenAI API delivers them. */
  toolCalls?: Array<{ name: string; arguments: string; id?: string }>;
}

interface NativeProvider {
  baseUrl: string;
  origin: string;
  /** Request bodies, in order, as the provider received them. */
  bodies: Array<Record<string, unknown>>;
  messages: (index: number) => Array<Record<string, unknown>>;
  count: number;
  close: () => Promise<void>;
}

async function startNativeProvider(turns: NativeTurn[]): Promise<NativeProvider> {
  const server = await startServer((_req, res) => {
    const index = Math.max(0, server.requests.length - 1);
    const turn = turns[Math.min(index, turns.length - 1)] ?? {};
    res.statusCode = 200;
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: turn.content ?? null,
              ...(turn.toolCalls && turn.toolCalls.length > 0
                ? {
                    tool_calls: turn.toolCalls.map((call, i) => ({
                      id: call.id ?? `call_native_${index}_${i}`,
                      type: "function",
                      function: { name: call.name, arguments: call.arguments },
                    })),
                  }
                : {}),
            },
          },
        ],
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
      }),
    );
  });
  const bodies = () =>
    server.requests.map((request) => JSON.parse(request.body || "{}") as Record<string, unknown>);
  return {
    baseUrl: `${server.origin}/v1`,
    origin: server.origin,
    get bodies() {
      return bodies();
    },
    messages: (index) =>
      ((bodies()[index]?.messages as Array<Record<string, unknown>>) ?? []).slice(),
    get count() {
      return server.requests.length;
    },
    close: server.close,
  };
}

/** A model turn that only answers (no tool call). */
function finalPlan(text: string): string {
  return JSON.stringify({ reasoning: "answering", steps: [], finalOutput: text });
}

/** The native web_search call with EMPTY arguments — the reported failure. */
function emptySearchCall(): NativeTurn {
  return { toolCalls: [{ name: "web_search", arguments: "{}" }] };
}

function searchCall(query: string): NativeTurn {
  return { toolCalls: [{ name: "web_search", arguments: JSON.stringify({ query }) }] };
}

// ── Recording the web_search executor's outbound call ────────────────────────
//
// The web_search executor reaches the network through the GLOBAL `fetch`; the
// LLM provider and the HTTP tool use the guarded `node:http` transport, so this
// stub can never intercept them. That makes "did the query actually reach the
// executor?" provable without a real network call.
//
// The payload mirrors the REAL DuckDuckGo results document (see
// webSearchLiveProtocol.e2e.test.ts for the captured shape): a results page
// whose hits are wrapped in `//duckduckgo.com/l/?uddg=<encoded target>`.

interface SearchRecorder {
  urls: string[];
}

const RESULTS_PAGE = `
<div class="result results_links"><h2 class="result__title">
  <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.test%2Fwhats-new&amp;rut=1c3">What&#x27;s New at AWS</a>
</h2><a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.test%2Fwhats-new">Stay current with the latest cloud computing services and features.</a></div>
<div class="result results_links"><h2 class="result__title">
  <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.test%2Faws-news&amp;rut=9ab">AWS news and announcements</a>
</h2><a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.test%2Faws-news">Cloud, AI and infrastructure updates from Amazon.</a></div>
`;

function stubSearchNetwork(page: string = RESULTS_PAGE): SearchRecorder {
  const recorder: SearchRecorder = { urls: [] };
  vi.stubGlobal("fetch", (input: unknown) => {
    const url =
      typeof input === "string" ? input : String((input as { url?: string } | null)?.url ?? input);
    recorder.urls.push(url);
    return Promise.resolve({
      ok: true,
      status: 200,
      text: async () => page,
      json: async () => ({}),
    });
  });
  return recorder;
}

type ToolSchema = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  strict?: boolean;
};

function declaredTools(body: Record<string, unknown>): ToolSchema[] {
  const tools = (body.tools as Array<{ function: ToolSchema & { parameters: Record<string, unknown> } }>) ?? [];
  return tools.map((tool) => ({ ...tool.function }));
}

/** The Web Research Agent fixture the reported failure used. */
async function prepareAgent() {
  const backend = newBackend();
  return await createAgent(backend, ALICE, {
    name: "Web Research Agent",
    tools: [{ toolId: "web_search", toolName: "Web Search" }],
    mode: "read-only",
  });
}

/** Configure the REAL OpenAI provider against the scripted endpoint. */
async function saveOpenAiSettings(client: Client, baseUrl: string) {
  await client.mutation(api.settings.save, {
    llmProvider: "openai",
    llmBaseUrl: baseUrl,
    llmModel: "gpt-4o",
    llmApiKey: "sk-test-native-tool-call",
    llmMode: "live",
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// A — the contract the model is given
// ─────────────────────────────────────────────────────────────────────────────

describe("web_search native contract", () => {
  it("declares the required `query` argument and asks the OpenAI provider for strict tool calling", async () => {
    const provider = await startNativeProvider([{ content: finalPlan("no tool needed") }]);
    const { client, agentId } = await prepareAgent();
    await saveOpenAiSettings(client, provider.baseUrl);

    try {
      const result = await client.action(api.runtime.executeAgent, {
        agentId,
        input: "Answer without tools.",
      });
      expect(result.status).toBe("completed");

      const webSearch = declaredTools(provider.bodies[0]).find((tool) => tool.name === "web_search");
      expect(webSearch).toBeDefined();
      // The required `query` schema travels to the model verbatim.
      expect(webSearch?.parameters.type).toBe("object");
      expect(webSearch?.parameters.required).toEqual(["query"]);
      expect(
        (webSearch?.parameters.properties as Record<string, unknown> | undefined)?.query,
      ).toBeDefined();
      // …and OpenAI strict structured tool calling enforces it at the protocol level.
      expect(webSearch?.strict).toBe(true);
      expect(webSearch?.parameters.additionalProperties).toBe(false);
      // The description states that `query` is mandatory and must carry the real
      // search phrase derived from the user's task.
      expect(String(webSearch?.description)).toMatch(/MANDATORY/);
      expect(String(webSearch?.description)).toMatch(/query/);
      expect(String(webSearch?.description)).toMatch(/never call this tool with empty arguments/i);
    } finally {
      await provider.close();
    }
  });

  it("leaves the definition untouched for an OpenAI-compatible endpoint (never invents `strict`)", async () => {
    const provider = await startNativeProvider([{ content: finalPlan("done") }]);
    const { client, agentId } = await prepareAgent();
    await useLiveProvider(client, provider.baseUrl);

    try {
      await client.action(api.runtime.executeAgent, { agentId, input: "Answer without tools." });

      const webSearch = declaredTools(provider.bodies[0]).find((tool) => tool.name === "web_search");
      expect(webSearch?.parameters.required).toEqual(["query"]);
      // The OpenAI-compatible abstraction is unchanged: no OpenAI-only field, and
      // no schema rewriting.
      expect(webSearch?.strict).toBeUndefined();
      expect(webSearch?.parameters.additionalProperties).toBeUndefined();
    } finally {
      await provider.close();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// B — an invalid native call is refused BEFORE execution, with a fix
// ─────────────────────────────────────────────────────────────────────────────

describe("a native web_search call with empty arguments", () => {
  it("is rejected before execution and answered with an actionable observation", async () => {
    const search = stubSearchNetwork();
    const provider = await startNativeProvider([
      emptySearchCall(),
      { content: finalPlan("I could not search, so this answer is not grounded in results.") },
    ]);
    const { client, agentId } = await prepareAgent();
    await useLiveProvider(client, provider.baseUrl);

    try {
      const result = await client.action(api.runtime.executeAgent, {
        agentId,
        input: "What are the latest developments in cloud computing?",
      });

      // The invalid call NEVER reached the executor.
      expect(search.urls).toEqual([]);
      // A single failed call is not escalated: the run is still a real run.
      expect(result.status).toBe("completed");

      const execution = await client.query(api.executions.get, {
        executionId: result.executionId,
      });
      const errorStep = execution?.steps.find((step) => step.type === "error");
      expect(String(errorStep?.output)).toContain("TOOL_ARGUMENTS_INVALID");
      expect(String(errorStep?.output)).toContain("query");
      // An invalid call is NOT a successful tool execution.
      expect(execution?.toolIdsUsed ?? []).toEqual([]);

      // The model's SECOND turn received the observation, bound to the tool call
      // of that same turn, and it says exactly what to fix.
      expect(provider.count).toBe(2);
      const turn2 = provider.messages(1);
      const assistant = turn2.find(
        (message) => message.role === "assistant" && (message.tool_calls as unknown[] | undefined)?.length,
      );
      const call = (assistant?.tool_calls as Array<{ id: string; function: { name: string } }>)[0];
      expect(call.function.name).toBe("web_search");
      const observation = turn2.find((message) => message.role === "tool");
      expect(observation).toBeDefined();
      expect(observation?.tool_call_id).toBe(call.id);
      expect(String(observation?.content)).toContain("TOOL_ARGUMENTS_INVALID");
      expect(String(observation?.content)).toContain("query");
      expect(String(observation?.content)).toMatch(/do not repeat the call with empty arguments/i);
    } finally {
      await provider.close();
    }
  });

  it("lets the model correct itself so the real query reaches the executor", async () => {
    const search = stubSearchNetwork();
    const query = "latest major developments in AWS cloud computing";
    const provider = await startNativeProvider([
      emptySearchCall(),
      searchCall(query),
      { content: finalPlan("Grounded answer built from the observed search results.") },
    ]);
    const { client, agentId } = await prepareAgent();
    await useLiveProvider(client, provider.baseUrl);

    try {
      const result = await client.action(api.runtime.executeAgent, {
        agentId,
        input: `Research this and report back: ${query}`,
      });

      expect(result.status).toBe("completed");
      expect(result.finalOutput).toContain("Grounded answer");
      // The corrected query reached the web_search executor, for real — at the
      // RESULTS endpoint, not the entity instant-answer endpoint.
      expect(search.urls).toHaveLength(1);
      expect(search.urls[0]).toContain("html.duckduckgo.com");
      expect(search.urls[0]).toContain(`q=${encodeURIComponent(query)}`);
      // Only the valid call counts as a used tool.
      expect(result.usedTools).toEqual(["web_search"]);
      expect(provider.count).toBe(3);

      const execution = await client.query(api.executions.get, {
        executionId: result.executionId,
      });
      const types = execution?.steps.map((step) => step.type) ?? [];
      expect(types).toContain("error");
      expect(types).toContain("tool_call");
      expect(types.filter((type) => type === "observation").length).toBeGreaterThanOrEqual(2);
      expect(execution?.toolIdsUsed).toContain("web_search");
      // The successful observation carries REAL results (decoded target URLs).
      const resultObservation = execution?.steps.find(
        (step) => step.type === "observation" && String(step.output).includes("example.test"),
      );
      expect(String(resultObservation?.output)).toContain("What's New at AWS");
    } finally {
      await provider.close();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// C — repeated failures must not be reported as a success
// ─────────────────────────────────────────────────────────────────────────────

describe("repeated invalid native web_search calls", () => {
  it("fail the run instead of completing with an unsupported fallback answer", async () => {
    const search = stubSearchNetwork();
    // Exactly the reported behaviour: four identical empty calls, then a fallback.
    const provider = await startNativeProvider([
      emptySearchCall(),
      emptySearchCall(),
      emptySearchCall(),
      emptySearchCall(),
      { content: finalPlan("Fallback answer that no search result supports.") },
    ]);
    const { client, agentId } = await prepareAgent();
    await useLiveProvider(client, provider.baseUrl);

    try {
      await expect(
        client.action(api.runtime.executeAgent, {
          agentId,
          input: "What are the latest major developments in AWS cloud computing?",
        }),
      ).rejects.toThrow(/TOOL_EXECUTION_FAILED/);

      // The model was given FOUR actionable observations… and never executed a search.
      expect(provider.count).toBe(5);
      expect(search.urls).toEqual([]);

      const rows = await client.query(api.executions.listByUser, {});
      const failed = rows[0];
      expect(failed.status).toBe("failed");
      expect(failed.error?.code).toBe("TOOL_EXECUTION_FAILED");
      expect(failed.toolIdsUsed ?? []).toEqual([]);

      const execution = await client.query(api.executions.get, { executionId: failed._id });
      // FOUR failures are on the record; ZERO tool calls succeeded.
      expect(execution?.steps.filter((step) => step.type === "error")).toHaveLength(4);
      expect(execution?.steps.filter((step) => step.type === "tool_call")).toHaveLength(0);
      expect(String(failed.error?.message ?? "")).toContain("web_search");
    } finally {
      await provider.close();
    }
  });
});
