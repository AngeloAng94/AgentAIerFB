/// <reference types="vite/client" />

/**
 * Protocol-level regression for the REAL Live failure (execution
 * `k97ds3fw3aqnjx3r10d74tqgvx8favcc`, mode live, origin test-lab).
 *
 * The persisted production trace — not the UI — is the authority here:
 *
 *   step 0  tool_call  web_search  input {"query":"latest major developments in AWS cloud computing 2023"}  output {"results": []}
 *   step 1  observation            output {"results": []}
 *   step 2  tool_call  web_search  input {"query":"AWS cloud computing updates October 2023"}               output {"results": []}
 *   … six DIFFERENT, perfectly VALID queries …
 *   execution.status     = "completed"
 *   execution.toolIdsUsed = ["web_search" × 6]
 *   execution.output      = "I was unable to retrieve any recent information on major developments in AWS cloud computing…"
 *
 * So the arguments were NEVER missing — the model sent a real query every time.
 * The executor answered every one of those queries "successfully" with ZERO
 * results, because it queried DuckDuckGo's INSTANT-ANSWER endpoint
 * (`api.duckduckgo.com/?format=json`), which answers entity questions and is not
 * a web search: for a topical query it returns
 * `{"AbstractText":"","RelatedTopics":[],"Results":[]}`.
 *
 * The model therefore never received a single source, retried with different
 * queries (correct behaviour), then answered honestly — and the product recorded
 * a completed run with a successful tool use.
 *
 * These tests pin the fixed behaviour at the protocol level:
 *   A. the real results document parses into real, decoded source URLs;
 *   B. an empty result set is NOT a successful tool execution, the trace keeps
 *      the query the model actually sent, and the run FAILS instead of
 *      completing with an ungrounded answer;
 *   C. a real result set reaches the model as a native tool observation and the
 *      run completes grounded in it.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { api } from "../../convex/_generated/api";
import { parseSearchResults, runTool, unwrapSearchResultUrl, webSearchExecutor } from "./executors";
import { ALICE, createAgent, newBackend, startServer, useLiveProvider } from "./harness";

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

afterEach(() => {
  vi.unstubAllGlobals();
});

// ── The real document shape (captured from DuckDuckGo's results endpoint) ────
// Note the redirect wrapper (`//duckduckgo.com/l/?uddg=<encoded target>`) and the
// HTML entities in the titles: both must be resolved before the model sees them.

const REAL_RESULTS_PAGE = `<!DOCTYPE html><html><body>
<div class="result results_links results_links_deep web-result">
  <h2 class="result__title">
    <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Faws.amazon.com%2Fnew%2F&amp;rut=16b1bf57">What&#x27;s New at AWS - Cloud Innovation &amp; News</a>
  </h2>
  <a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Faws.amazon.com%2Fnew%2F">What&#x27;s New with AWS Stay current with our latest cloud computing services, features, and regional expansions.</a>
</div>
<div class="result results_links results_links_deep web-result">
  <h2 class="result__title">
    <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fwww.aboutamazon.com%2Famazon-aws-news&amp;rut=56c1648e">The latest AWS news: Cloud, AI, and infrastructure updates</a>
  </h2>
  <a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fwww.aboutamazon.com%2Famazon-aws-news">AWS news and announcements on cloud computing, AI services and infrastructure.</a>
</div>
</body></html>`;

/** A results page with NO hits — what the instant-answer endpoint effectively returned. */
const EMPTY_RESULTS_PAGE = `<!DOCTYPE html><html><body><div class="no-results">No results.</div></body></html>`;

/** The exact queries the real gpt-4o run sent (persisted trace, in order). */
const PRODUCTION_QUERIES = [
  "latest major developments in AWS cloud computing 2023",
  "AWS cloud computing updates October 2023",
  "AWS re:Invent 2023 announcements",
];

/** The exact answer the real run produced when no source had been retrieved. */
const PRODUCTION_FALLBACK_OUTPUT =
  "I was unable to retrieve any recent information on major developments in AWS cloud computing. It might be helpful to check AWS's official website or their news section for the latest updates.";

// ── The search endpoint stub (the executor uses global `fetch`) ──────────────

interface SearchRecorder {
  urls: string[];
}

function stubSearchEndpoint(page: string): SearchRecorder {
  const recorder: SearchRecorder = { urls: [] };
  vi.stubGlobal("fetch", (input: unknown) => {
    const url =
      typeof input === "string" ? input : String((input as { url?: string } | null)?.url ?? input);
    recorder.urls.push(url);
    return Promise.resolve({ ok: true, status: 200, text: async () => page, json: async () => ({}) });
  });
  return recorder;
}

// ── A provider that speaks NATIVE OpenAI tool calling ────────────────────────

interface NativeTurn {
  content?: string | null;
  toolCalls?: Array<{ name: string; arguments: string }>;
}

interface NativeProvider {
  baseUrl: string;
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
                      id: `call_native_${index}_${i}`,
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
  return {
    baseUrl: `${server.origin}/v1`,
    messages: (index) => {
      const body = JSON.parse(server.requests[index]?.body ?? "{}") as {
        messages?: Array<Record<string, unknown>>;
      };
      return body.messages ?? [];
    },
    get count() {
      return server.requests.length;
    },
    close: server.close,
  };
}

function searchTurn(query: string): NativeTurn {
  return { toolCalls: [{ name: "web_search", arguments: JSON.stringify({ query }) }] };
}

async function prepareAgent() {
  const backend = newBackend();
  return await createAgent(backend, ALICE, {
    name: "Web Research Agent",
    tools: [{ toolId: "web_search", toolName: "Web Search" }],
    mode: "read-only",
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// A — the real document shape parses into real sources
// ─────────────────────────────────────────────────────────────────────────────

describe("DuckDuckGo results document", () => {
  it("resolves the redirect wrapper and entities into real source URLs", () => {
    const results = parseSearchResults(REAL_RESULTS_PAGE);
    expect(results).toHaveLength(2);
    // The model must receive the REAL destination, not the redirect wrapper.
    expect(results[0].url).toBe("https://aws.amazon.com/new/");
    expect(results[0].title).toBe("What's New at AWS - Cloud Innovation & News");
    expect(results[0].snippet).toContain("latest cloud computing services");
    expect(results[1].url).toBe("https://www.aboutamazon.com/amazon-aws-news");
    expect(results.every((result) => !result.url.includes("duckduckgo.com/l/"))).toBe(true);

    // The wrapper itself is understood, and a plain href is left alone.
    expect(unwrapSearchResultUrl("https://example.test/plain")).toBe("https://example.test/plain");
    expect(
      unwrapSearchResultUrl("//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.test%2Fx&amp;rut=1"),
    ).toBe("https://example.test/x");

    // A document without hits yields NO results (that is what the old endpoint
    // returned for every topical query).
    expect(parseSearchResults(EMPTY_RESULTS_PAGE)).toEqual([]);
  });

  it("does not report an empty result set as a successful search", async () => {
    const empty = stubSearchEndpoint(EMPTY_RESULTS_PAGE);
    const failed = await runTool(webSearchExecutor, { query: PRODUCTION_QUERIES[0] }, {
      mode: "live",
      timeoutMs: 5000,
    });
    expect(empty.urls).toHaveLength(1);
    expect(failed.ok).toBe(false);
    expect(String(failed.error)).toContain("WEB_SEARCH_NO_RESULTS");
    expect(failed.output).toBeNull();

    vi.unstubAllGlobals();
    const real = stubSearchEndpoint(REAL_RESULTS_PAGE);
    const succeeded = await runTool(webSearchExecutor, { query: PRODUCTION_QUERIES[0] }, {
      mode: "live",
      timeoutMs: 5000,
    });
    expect(real.urls[0]).toContain("html.duckduckgo.com");
    expect(succeeded.ok).toBe(true);
    const output = succeeded.output as { count: number; results: Array<{ url: string }> };
    expect(output.count).toBe(2);
    expect(output.results[0].url).toBe("https://aws.amazon.com/new/");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// B — the exact production failure, end to end through the real loop
// ─────────────────────────────────────────────────────────────────────────────

describe("the production failure (valid queries, zero results)", () => {
  it("keeps the real queries on the record and FAILS instead of completing ungrounded", async () => {
    // Every search answers with an empty result set — exactly what the
    // instant-answer endpoint returned for all six production queries.
    const search = stubSearchEndpoint(EMPTY_RESULTS_PAGE);
    const provider = await startNativeProvider([
      ...PRODUCTION_QUERIES.map(searchTurn),
      { content: PRODUCTION_FALLBACK_OUTPUT },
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

      // Every real query REACHED the executor — the arguments were never lost.
      expect(search.urls).toHaveLength(PRODUCTION_QUERIES.length);
      PRODUCTION_QUERIES.forEach((query, index) => {
        expect(search.urls[index]).toContain(`q=${encodeURIComponent(query)}`);
      });

      // The run is NOT reported as a completed success…
      const rows = await client.query(api.executions.listByUser, {});
      const failed = rows[0];
      expect(failed.status).toBe("failed");
      expect(failed.error?.code).toBe("TOOL_EXECUTION_FAILED");
      expect(failed.toolIdsUsed ?? []).toEqual([]);
      // …and the ungrounded "I was unable to retrieve…" answer is not the output.
      expect(String(failed.output ?? "")).not.toContain("unable to retrieve");

      const execution = await client.query(api.executions.get, { executionId: failed._id });
      const errorSteps = execution?.steps.filter((step) => step.type === "error") ?? [];
      expect(errorSteps).toHaveLength(PRODUCTION_QUERIES.length);
      // The trace keeps WHAT THE MODEL ACTUALLY SENT — the evidence the original
      // trace lacked (it showed `input: {}` for every failure).
      const recordedQueries = errorSteps.map(
        (step) => (step.toolCall as { input?: { query?: string } } | undefined)?.input?.query,
      );
      expect(recordedQueries).toEqual(PRODUCTION_QUERIES);
      // …and the reason is truthful: no results, not a silent empty success.
      for (const step of errorSteps) {
        expect(String(step.output)).toContain("WEB_SEARCH_NO_RESULTS");
      }
      // No successful tool execution is claimed anywhere in the trace.
      expect(execution?.steps.filter((step) => step.type === "tool_call")).toHaveLength(0);
    } finally {
      await provider.close();
    }
  });

  it("delivers that truthful reason to the model as a native tool observation", async () => {
    const search = stubSearchEndpoint(EMPTY_RESULTS_PAGE);
    const provider = await startNativeProvider([
      searchTurn(PRODUCTION_QUERIES[0]),
      searchTurn(PRODUCTION_QUERIES[1]),
      { content: PRODUCTION_FALLBACK_OUTPUT },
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
      expect(search.urls).toHaveLength(2);

      // The second request is a structurally valid OpenAI tool exchange…
      const turn2 = provider.messages(1);
      const assistant = turn2.find(
        (message) => message.role === "assistant" && (message.tool_calls as unknown[] | undefined)?.length,
      );
      const call = (assistant?.tool_calls as Array<{ id: string }>)[0];
      const observation = turn2.find((message) => message.role === "tool");
      expect(observation?.tool_call_id).toBe(call.id);
      // …whose observation states the real reason instead of an empty success.
      expect(String(observation?.content)).toContain("WEB_SEARCH_NO_RESULTS");
      expect(String(observation?.content)).not.toBe("{\n  \"results\": []\n}");
    } finally {
      await provider.close();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// C — a real search result reaches the model and grounds the answer
// ─────────────────────────────────────────────────────────────────────────────

describe("the fixed tool contract (valid query, real results)", () => {
  it("feeds real sources back to the model and completes grounded in them", async () => {
    const search = stubSearchEndpoint(REAL_RESULTS_PAGE);
    const provider = await startNativeProvider([
      searchTurn(PRODUCTION_QUERIES[0]),
      {
        content:
          "AWS now lists its newest cloud computing services, features and regional expansions on its What's New page.",
      },
    ]);
    const { client, agentId } = await prepareAgent();
    await useLiveProvider(client, provider.baseUrl);

    try {
      const result = await client.action(api.runtime.executeAgent, {
        agentId,
        input: "What are the latest major developments in AWS cloud computing?",
      });

      expect(result.status).toBe("completed");
      expect(result.usedTools).toEqual(["web_search"]);
      expect(search.urls).toHaveLength(1);
      expect(search.urls[0]).toContain(`q=${encodeURIComponent(PRODUCTION_QUERIES[0])}`);

      const execution = await client.query(api.executions.get, { executionId: result.executionId });
      const observation = execution?.steps.find((step) => step.type === "observation");
      // The observation carries the REAL source the model can cite.
      expect(String(observation?.output)).toContain("https://aws.amazon.com/new/");
      expect(String(observation?.output)).toContain("What's New at AWS");

      // …and it was handed to the model before the final answer.
      const turn2 = provider.messages(1);
      const toolReply = turn2.find((message) => message.role === "tool");
      expect(String(toolReply?.content)).toContain("https://aws.amazon.com/new/");
    } finally {
      await provider.close();
    }
  });
});
