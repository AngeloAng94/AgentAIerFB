/// <reference types="vite/client" />

/**
 * Regression coverage for the proven final-output serialization defect
 * (real Live execution `k972nneszrtfkczeykqayh0hdn8fa90g`).
 *
 * The persisted trace proved the failure end to end:
 *
 *   web_search args → real executor results → persisted observations →
 *   LLM tool messages → OpenAI → model answers with a structured
 *   `finalOutput` ARRAY OF 5 OBJECTS → runtime `String(plan.finalOutput)` →
 *   "[object Object],[object Object],[object Object],[object Object],[object Object]"
 *
 * Everything up to the LLM boundary was correct; the corruption happened only
 * when the model's structured answer was turned into the persisted string. These
 * tests pin the ONE serialization policy for every runtime path that produces the
 * final output:
 *
 *   A. a string answer is preserved EXACTLY (free-form/markdown responses keep
 *      working, byte for byte);
 *   B/C. an array / plain object is serialized as valid readable JSON;
 *   D/E. numbers and booleans become their text;
 *   F. null / undefined / unserializable shapes degrade safely and never throw;
 *   G. an existing free-form LLM response is unchanged end to end;
 *   H. the exact production shape (a parsed plan whose `finalOutput` is an array
 *      of 5 objects) is persisted as readable JSON and never as "[object Object]".
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { api } from "../../convex/_generated/api";
import { serializeFinalOutput } from "./finalOutput";
import { ALICE, createAgent, newBackend, startProvider, useLiveProvider } from "./harness";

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

// ── The exact production shape: 5 items, each with the requested fields ──────

const FIVE_ITEMS = [
  {
    title: "AWS Weekly Roundup: GPT-6 Sol and Luna, Claude Opus 5.5 on Amazon Bedrock",
    date: "2026-09-28",
    significance: "First availability of the new frontier models on Amazon Bedrock.",
    url: "https://aws.amazon.com/blogs/aws/aws-weekly-roundup-2026-09-28/",
  },
  {
    title: "Amazon EventBridge relaunches event buses for enterprise scale",
    date: "2026-09-24",
    significance: "A new enhanced Custom event bus for cross-account event-driven designs.",
    url: "https://www.daily-aws.com/headlines/20260924/",
  },
  {
    title: "Amazon Bedrock Managed Knowledge Base adds Salesforce and Zendesk connectors",
    date: "2026-09-23",
    significance: "Native RAG data sources without a custom ingestion pipeline.",
    url: "https://www.daily-aws.com/headlines/20260923/",
  },
  {
    title: "Billing Transfer supports automatic billing group creation",
    date: "2026-09-22",
    significance: "Removes manual billing group configuration for two-level transfers.",
    url: "https://www.daily-aws.com/headlines/20260922/",
  },
  {
    title: "What's New at AWS - Cloud Innovation & News",
    date: "2026-09-21",
    significance: "Official AWS feed of launches and regional expansions.",
    url: "https://aws.amazon.com/new/",
  },
];

// ─────────────────────────────────────────────────────────────────────────────
// A–F — the serialization policy itself
// ─────────────────────────────────────────────────────────────────────────────

describe("serializeFinalOutput", () => {
  it("A — preserves a string answer exactly, byte for byte", () => {
    expect(serializeFinalOutput("plain answer")).toBe("plain answer");
    const markdown = "## Report\n\n- item one\n- item two\n\n  indented\ttext  \n";
    expect(serializeFinalOutput(markdown)).toBe(markdown);
    expect(serializeFinalOutput("")).toBe("");
    // Even the literal text is preserved: it is the model's answer.
    expect(serializeFinalOutput("[object Object]")).toBe("[object Object]");
  });

  it("B — serializes an array of objects as readable JSON (never '[object Object]')", () => {
    const value = [
      { title: "AWS EventBridge", date: "2026-09-24" },
      { title: "GPT-6", date: "2026-09-22" },
    ];
    const text = serializeFinalOutput(value);
    expect(text).not.toContain("[object Object]");
    expect(text).toContain('"title": "AWS EventBridge"');
    expect(text).toContain("\n"); // pretty-printed, not one long line
    expect(JSON.parse(text)).toEqual(value);
  });

  it("C — serializes a single object as readable JSON", () => {
    const value = { title: "AWS EventBridge", meta: { region: "eu-west-1", count: 3 } };
    const text = serializeFinalOutput(value);
    expect(text).not.toContain("[object Object]");
    expect(JSON.parse(text)).toEqual(value);
  });

  it("D — renders numbers as text", () => {
    expect(serializeFinalOutput(42)).toBe("42");
    expect(serializeFinalOutput(0)).toBe("0");
    expect(serializeFinalOutput(-3.5)).toBe("-3.5");
  });

  it("E — renders booleans as text", () => {
    expect(serializeFinalOutput(true)).toBe("true");
    expect(serializeFinalOutput(false)).toBe("false");
  });

  it("F — handles null/undefined and unserializable shapes safely, never throwing", () => {
    expect(serializeFinalOutput(null)).toBe("");
    expect(serializeFinalOutput(undefined)).toBe("");
    expect(serializeFinalOutput(() => "x")).toBe("");
    expect(serializeFinalOutput(Symbol("x"))).toBe("");

    const circular: Record<string, unknown> = { name: "report" };
    circular.self = circular;
    expect(() => serializeFinalOutput(circular)).not.toThrow();
    expect(serializeFinalOutput(circular)).toBe("");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// G/H — through the real execution loop and persistence
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Arrange a Live run: scripted provider, fresh backend and agent. The provider
 * setting itself is applied from inside each test body, because `useLiveProvider`
 * is named like a hook and eslint's rules-of-hooks only accepts it in a component
 * or custom-hook scope, not in a plain helper like this one.
 */
async function startLive(planContent: string) {
  const provider = await startProvider([planContent]);
  const backend = newBackend();
  const { client, agentId } = await createAgent(backend, ALICE, {
    name: "Final Output Agent",
    tools: [{ toolId: "web_search", toolName: "Web Search" }],
    mode: "read-only",
  });
  return { provider, client, agentId };
}

type LiveRun = Awaited<ReturnType<typeof startLive>>;

/** Execute through the real runtime and read back the persisted execution. */
async function executeLive(live: LiveRun, input = "Find exactly 5 AWS announcements.") {
  try {
    const result = await live.client.action(api.runtime.executeAgent, {
      agentId: live.agentId,
      input,
    });
    const execution = await live.client.query(api.executions.get, {
      executionId: result.executionId,
    });
    return { result, execution };
  } finally {
    await live.provider.close();
  }
}

describe("final output through the runtime", () => {
  it("H — a plan whose finalOutput is an array of 5 objects persists as readable JSON", async () => {
    const live = await startLive(
      JSON.stringify({ reasoning: "five items collected", finalOutput: FIVE_ITEMS }),
    );
    await useLiveProvider(live.client, live.provider.baseUrl);
    const { result, execution } = await executeLive(live);

    expect(result.status).toBe("completed");
    // The persisted output is the readable serialization, never "[object Object]".
    expect(String(execution?.output)).not.toContain("[object Object]");
    expect(result.finalOutput).not.toContain("[object Object]");

    const persisted = JSON.parse(String(execution?.output)) as typeof FIVE_ITEMS;
    expect(persisted).toHaveLength(5);
    expect(persisted.map((item) => item.title)).toEqual(FIVE_ITEMS.map((item) => item.title));
    expect(persisted.map((item) => item.url)).toEqual(FIVE_ITEMS.map((item) => item.url));
    // Every item keeps its requested fields (title, date, significance, url).
    for (const item of persisted) {
      expect(Object.keys(item).sort()).toEqual(["date", "significance", "title", "url"]);
    }
    // The persisted output never loses the real source URLs.
    expect(String(execution?.output)).toContain("https://aws.amazon.com/new/");
    expect(result.finalOutput).toBe(String(execution?.output));
  });

  it("H — the same shape through the one-shot plan path is also serialized safely", async () => {
    const live = await startLive(
      JSON.stringify({ reasoning: "answered", steps: [], finalOutput: FIVE_ITEMS }),
    );
    await useLiveProvider(live.client, live.provider.baseUrl);
    const { result, execution } = await executeLive(live);

    expect(result.status).toBe("completed");
    expect(String(execution?.output)).not.toContain("[object Object]");
    expect(JSON.parse(String(execution?.output))).toHaveLength(5);
  });

  it("B/C/D — structured shapes reach persistence in readable form", async () => {
    const singleRun = await startLive(
      JSON.stringify({ reasoning: "summary", finalOutput: { report: "AWS", count: 5 } }),
    );
    await useLiveProvider(singleRun.client, singleRun.provider.baseUrl);
    const single = await executeLive(singleRun);
    expect(String(single.execution?.output)).not.toContain("[object Object]");
    expect(JSON.parse(String(single.execution?.output))).toEqual({ report: "AWS", count: 5 });

    const numericRun = await startLive(JSON.stringify({ reasoning: "count", finalOutput: 5 }));
    await useLiveProvider(numericRun.client, numericRun.provider.baseUrl);
    const numeric = await executeLive(numericRun);
    expect(numeric.result.finalOutput).toBe("5");

    const booleanRun = await startLive(JSON.stringify({ reasoning: "flag", finalOutput: true }));
    await useLiveProvider(booleanRun.client, booleanRun.provider.baseUrl);
    const boolean = await executeLive(booleanRun);
    expect(boolean.result.finalOutput).toBe("true");
  });

  it("F — a null finalOutput degrades consistently instead of persisting 'null'", async () => {
    const live = await startLive(
      JSON.stringify({ reasoning: "nothing to report", finalOutput: null }),
    );
    await useLiveProvider(live.client, live.provider.baseUrl);
    const { result } = await executeLive(live);
    expect(result.finalOutput).toBe("(no output produced)");
  });

  it("G — an existing free-form LLM response is preserved exactly", async () => {
    const prose =
      "Here are the latest AWS developments:\n\n1. New model availability\n2. Regional expansion\n\nSee the AWS News Blog for details.";
    const live = await startLive(prose);
    await useLiveProvider(live.client, live.provider.baseUrl);
    const { result, execution } = await executeLive(live);

    expect(result.status).toBe("completed");
    expect(result.finalOutput).toBe(prose);
    expect(String(execution?.output)).toBe(prose);
  });

  it("G — the demo path keeps its scripted string answer unchanged", async () => {
    const backend = newBackend();
    const { client, agentId } = await createAgent(backend, ALICE, {
      name: "Research Sidekick",
      tools: [{ toolId: "web_search", toolName: "Web Search" }],
      mode: "read-only",
    });

    const result = await client.action(api.runtime.executeAgent, {
      agentId,
      input: "Research solid-state battery density trends.",
    });
    const execution = await client.query(api.executions.get, { executionId: result.executionId });

    expect(result.mode).toBe("demo");
    expect(result.status).toBe("completed");
    expect(result.finalOutput).toContain("Research Report");
    expect(result.finalOutput).not.toContain("[object Object]");
    expect(String(execution?.output)).toBe(result.finalOutput);
  });
});
