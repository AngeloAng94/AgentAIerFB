import { describe, expect, it } from "vitest";
import { emptySpec } from "./spec";
import { isToolAuthorized, validateSpecification, type ToolRegistryEntry } from "./validation";
import { compileSpecification } from "./compiler";
import { AGENT_ERROR_CODES, actionForCode, agentError, parseErrorChain } from "./errors";
import { UrlGuardError } from "./urlSafety";
import {
  DEFAULT_TIMEOUT_MS,
  LLMError,
  assertLiveReady,
  chatCompletion,
  isLive,
  resolveConfig,
  testConnection,
  type ProviderTransport,
} from "../../convex/llm";

/**
 * Hardening tests: permission model, tool authorization, error taxonomy and the
 * Demo Mode / Live Mode separation. These are the guarantees the release report
 * claims, so they are asserted rather than described.
 */

const registry: ToolRegistryEntry[] = [
  {
    toolId: "web_search",
    name: "Web Search",
    description: "Search the web",
    executor: "web_search",
    executable: true,
    permissions: ["read-only"],
  },
  {
    toolId: "aws_cost_explorer",
    name: "AWS Cost Explorer",
    description: "Read cloud cost data",
    executor: "mock",
    executable: false,
    permissions: ["read-only"],
  },
  {
    toolId: "servicenow_api",
    name: "ServiceNow API",
    description: "Read and modify CMDB records",
    executor: "mock",
    executable: false,
    requiresApproval: false,
    permissions: ["read-only", "read-modify"],
  },
];

function specWith(mode: string, toolId: string) {
  return {
    ...emptySpec(),
    name: "IT Support Agent",
    description: "Handles IT requests",
    goal: "Resolve IT requests from company documentation",
    instructions: "Look up the CI, then update it.",
    permissions: { mode: mode as never, requiresApproval: [] },
    tools: [{ toolId, toolName: toolId, enabled: true }],
  };
}

describe("permission model (isToolAuthorized)", () => {
  it("only allows tool scopes covered by the agent permission mode", () => {
    expect(isToolAuthorized("read-only", ["read-only"]).authorized).toBe(true);
    expect(isToolAuthorized("read-only", ["read-create"]).authorized).toBe(false);
    expect(isToolAuthorized("read-create", ["read-only", "read-create"]).authorized).toBe(true);
    expect(isToolAuthorized("read-modify", ["read-modify"]).authorized).toBe(true);
    expect(isToolAuthorized("read-modify", ["read-create"]).authorized).toBe(true);
    expect(isToolAuthorized("full-access", ["delete"]).authorized).toBe(true);
  });

  it("defaults to the safest mode and refuses unknown scopes", () => {
    expect(isToolAuthorized(undefined, ["read-modify"]).authorized).toBe(false);
    expect(isToolAuthorized("not-a-mode", ["read-only"]).authorized).toBe(true);
    expect(isToolAuthorized("read-only", ["unknown-scope"]).authorized).toBe(false);
    expect(isToolAuthorized("read-only", []).authorized).toBe(true);
  });

  it("explains the refusal in plain language", () => {
    const decision = isToolAuthorized("read-only", ["read-modify"]);
    expect(decision.authorized).toBe(false);
    expect(decision.reason).toContain("read-modify");
    expect(decision.reason).toContain("read-only");
  });
});

describe("tool authorization in validation and compilation", () => {
  it("warns in validation when the permission mode cannot run a tool", () => {
    const result = validateSpecification(specWith("read-only", "servicenow_api"), registry);
    const issue = result.warnings.find((i) => i.code === "TOOL_NOT_AUTHORIZED");
    expect(issue).toBeTruthy();
    expect(issue?.message).toContain("ServiceNow API");
  });

  it("marks the compiled binding as unauthorized so the runtime refuses it", () => {
    const denied = compileSpecification(specWith("read-only", "servicenow_api"), {
      registry,
      liveMode: false,
    });
    expect(denied.ok).toBe(true);
    expect(denied.config?.tools[0].authorized).toBe(false);
    expect(denied.config?.tools[0].authorizationReason).toContain("read-modify");
  });

  it("authorizes the same tool once the permission mode is widened", () => {
    const allowed = compileSpecification(specWith("read-modify", "servicenow_api"), {
      registry,
      liveMode: false,
    });
    expect(allowed.config?.tools[0].authorized).toBe(true);
    expect(allowed.config?.tools[0].authorizationReason).toBeUndefined();
    expect(allowed.config?.tools[0].permissions).toEqual(["read-only", "read-modify"]);
  });
});

describe("error taxonomy", () => {
  const required = [
    "LLM_AUTH",
    "LLM_NOT_CONFIGURED",
    "LLM_NETWORK",
    "LLM_TIMEOUT",
    "SPEC_INVALID",
    "TOOL_NOT_FOUND",
    "TOOL_NOT_AUTHORIZED",
    "TOOL_FAILED",
    "EXECUTION_TIMEOUT",
    "EXECUTION_CANCELLED",
    "KNOWLEDGE_ERROR",
  ] as const;

  it("documents every code required by the release contract", () => {
    for (const code of required) {
      expect(AGENT_ERROR_CODES).toContain(code);
    }
  });

  it("parses `CODE:message` without leaking anything else", () => {
    for (const code of required) {
      const parsed = parseErrorChain(new Error(`${code}:something concrete`));
      expect(parsed.code).toBe(code);
      expect(parsed.message).toBe("something concrete");
    }
  });

  it("never surfaces a stack trace and points to the next action", () => {
    const err = agentError(new Error("LLM_AUTH:Your API key is invalid or missing."));
    expect(err.code).toBe("LLM_AUTH");
    expect(err.message).not.toMatch(/\n\s+at\s/);
    expect(err.action).toBe("open-ai-settings");
    expect(actionForCode("TOOL_NOT_AUTHORIZED")).toBe("configure-tool");
    expect(actionForCode("AUTH_REQUIRED")).toBe("none");
  });

  it("classifies unlabelled provider failures instead of hiding them", () => {
    expect(parseErrorChain(new Error("Request failed with status 401")).code).toBe("LLM_AUTH");
    expect(parseErrorChain(new Error("fetch failed ECONNREFUSED")).code).toBe("LLM_NETWORK");
    expect(parseErrorChain(new Error("The operation was aborted")).code).toBe("LLM_TIMEOUT");
  });

  it("produces `CODE:message` from LLMError", () => {
    expect(new LLMError("LLM_TIMEOUT", "too slow").message).toBe("LLM_TIMEOUT:too slow");
  });
});

describe("Demo Mode / Live Mode separation", () => {
  it("holds config resolution and timeout defaults", () => {
    const config = resolveConfig({ llmMode: "demo" });
    expect(config.mode).toBe("demo");
    expect(config.timeoutMs).toBe(DEFAULT_TIMEOUT_MS);
    expect(isLive(config)).toBe(false);
  });

  it("fails explicitly when Live Mode has no key — never a silent demo run", () => {
    const saved = process.env.LLM_API_KEY;
    delete process.env.LLM_API_KEY;
    try {
      const halfConfigured = resolveConfig({ llmMode: "live" });
      expect(halfConfigured.mode).toBe("live");
      expect(isLive(halfConfigured)).toBe(false);
      expect(() => assertLiveReady(halfConfigured)).toThrowError(/LLM_NOT_CONFIGURED/);
    } finally {
      if (saved !== undefined) process.env.LLM_API_KEY = saved;
    }
  });

  it("accepts a fully configured Live Mode without throwing", () => {
    const live = resolveConfig({ llmMode: "live", llmApiKey: "sk-test-not-a-real-key" });
    expect(isLive(live)).toBe(true);
    expect(() => assertLiveReady(live)).not.toThrow();
  });

  it("keeps Demo Mode when the user explicitly selected it (env key does not promote it)", () => {
    const saved = process.env.LLM_API_KEY;
    process.env.LLM_API_KEY = "sk-env-should-not-promote";
    try {
      const demo = resolveConfig({ llmMode: "demo" });
      expect(demo.mode).toBe("demo");
      expect(isLive(demo)).toBe(false);
    } finally {
      if (saved === undefined) delete process.env.LLM_API_KEY;
      else process.env.LLM_API_KEY = saved;
    }
  });
});

// ── Live provider failures must be explicit ─────────────────────────────────
//
// The provider request is performed by the hardened outbound guard (pinned DNS,
// address classification, redirects refused — see v1Hardening.e2e.test.ts for
// those network-level guarantees). These tests drive the same transport seam to
// prove the provider FAILURE mapping; production never injects one.

type RawReply = { status: number; text: string };

type TransportImpl = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; timeoutMs?: number },
) => RawReply | Promise<RawReply> | Promise<never>;

function transport(impl: TransportImpl): ProviderTransport {
  return async (url, init) => {
    const reply = await impl(url, init);
    return {
      status: reply.status,
      ok: reply.status >= 200 && reply.status < 300,
      headers: {},
      text: reply.text,
      finalUrl: url,
      redirects: 0,
      pinnedAddress: "203.0.113.10",
    };
  };
}

const MESSAGES = [{ role: "user" as const, content: "hello" }];

function liveProvider() {
  return resolveConfig({
    llmMode: "live",
    llmApiKey: "sk-test-not-a-real-key",
    // A REAL, resolvable provider host: the address guard resolves DNS before
    // building a request, and `fetch` itself is stubbed below.
    llmBaseUrl: "https://api.openai.com/v1",
    llmModel: "test-model",
    llmProvider: "openai",
  });
}

const jsonReply = (body: unknown, status = 200): RawReply => ({
  status,
  text: JSON.stringify(body),
});

describe("Live Mode provider failures surface explicit codes (never a demo run)", () => {
  it("fails with LLM_NOT_CONFIGURED when no key is set, before any request", async () => {
    let called = false;
    const send = transport(() => {
      called = true;
      return jsonReply({});
    });
    const noKey = resolveConfig({ llmMode: "live" });
    await expect(chatCompletion(noKey, MESSAGES, undefined, send)).rejects.toMatchObject({
      code: "LLM_NOT_CONFIGURED",
    });
    expect(called).toBe(false);
  });

  it("maps HTTP 401 to LLM_AUTH", async () => {
    const send = transport(() => jsonReply({ error: "invalid api key" }, 401));
    await expect(chatCompletion(liveProvider(), MESSAGES, undefined, send)).rejects.toMatchObject({
      code: "LLM_AUTH",
    });
  });

  it("maps HTTP 429 to LLM_RATE_LIMIT and 5xx to LLM_SERVER_ERROR", async () => {
    const rateLimited = transport(() => jsonReply({ error: "slow down" }, 429));
    await expect(
      chatCompletion(liveProvider(), MESSAGES, undefined, rateLimited),
    ).rejects.toMatchObject({ code: "LLM_RATE_LIMIT" });
    const broken = transport(() => jsonReply({ error: "boom" }, 500));
    await expect(chatCompletion(liveProvider(), MESSAGES, undefined, broken)).rejects.toMatchObject({
      code: "LLM_SERVER_ERROR",
    });
  });

  it("maps a network failure to LLM_NETWORK", async () => {
    const send = transport(() => {
      throw new Error("fetch failed ECONNREFUSED");
    });
    await expect(chatCompletion(liveProvider(), MESSAGES, undefined, send)).rejects.toMatchObject({
      code: "LLM_NETWORK",
    });
  });

  it("maps a transport timeout to LLM_TIMEOUT", async () => {
    // The guarded transport raises URL_TIMEOUT when the request exceeds the
    // configured budget; that must never degrade into a generic network error.
    const send = transport(() => {
      throw new UrlGuardError("URL_TIMEOUT", "No response within 20ms.");
    });
    const config = { ...liveProvider(), timeoutMs: 20 };
    await expect(chatCompletion(config, MESSAGES, undefined, send)).rejects.toMatchObject({
      code: "LLM_TIMEOUT",
    });
  });

  it("maps an empty completion to LLM_BAD_RESPONSE", async () => {
    const send = transport(() => jsonReply({ choices: [{ message: { content: "" } }] }));
    await expect(chatCompletion(liveProvider(), MESSAGES, undefined, send)).rejects.toMatchObject({
      code: "LLM_BAD_RESPONSE",
    });
  });

  it("returns a useful, key-free result from Test Connection on failure", async () => {
    const send = transport(() => jsonReply({ error: "invalid api key" }, 401));
    const result = await testConnection(liveProvider(), send);
    expect(result.ok).toBe(false);
    expect(result.code).toBe("LLM_AUTH");
    expect(JSON.stringify(result)).not.toContain("sk-test");
  });

  it("returns Connected and usage metadata on success", async () => {
    const send = transport(() =>
      jsonReply({
        choices: [{ message: { content: "ok" } }],
        usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
      }),
    );
    const result = await testConnection(liveProvider(), send);
    expect(result.ok).toBe(true);
    const completion = await chatCompletion(liveProvider(), MESSAGES, undefined, send);
    expect(completion.content).toBe("ok");
    expect(completion.tokenUsage.total).toBe(4);
  });
});
