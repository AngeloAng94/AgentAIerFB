/// <reference types="vite/client" />

/**
 * AgentAIer — P0.8: consolidated security regression evidence.
 *
 * One suite for the four families the hardening milestone is judged on, run
 * against the REAL backend and the REAL HTTP surface:
 *
 *   AUTH          missing / invalid / revoked / mis-scoped deployment API keys
 *   AUTHORIZATION user A → user B's deployment, execution, export and approval
 *   SECRETS       no plaintext credential in the database
 *   RUNTIME       unauthorized tool, invalid tool arguments, observation fed
 *                 back to the model, max iterations, duplicate approval
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ALICE,
  BOB,
  clearLlmEnv,
  createAgent,
  newBackend,
  startJsonServer,
  startProvider,
} from "./harness";
import { api } from "../../convex/_generated/api";

const restoreEnv = clearLlmEnv();
beforeAll(() => {
  process.env.AGENT_HTTP_ALLOW_PRIVATE = "1";
});
afterAll(() => restoreEnv());

const ALICE_KEY = "sk-p0-authz-alice-7f21";
const WELL_FORMED_BUT_UNKNOWN = `agai_${"a".repeat(43)}`;

async function infrastructure(backend: ReturnType<typeof newBackend>, who: typeof ALICE, name: string) {
  const { client, agentId } = await createAgent(backend, who, {
    name,
    tools: [{ toolId: "http_api", toolName: "HTTP API" }],
    mode: "read-create",
  });
  const deployment = await client.mutation(api.deployments.deploy, {
    agentId,
    environment: "production",
  });
  const key = await client.action(api.apiKeys.create, {
    deploymentId: deployment.deploymentId,
    name: `${name} key`,
  });
  return { client, agentId, deployment, key };
}

async function runOverHttp(
  backend: ReturnType<typeof newBackend>,
  deploymentId: string,
  apiKey?: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await backend.fetch(`/v1/deployments/${deploymentId}/run`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
    },
    body: JSON.stringify({ input: { message: "Report the current state." } }),
  });
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
  };
}

function errorCode(body: Record<string, unknown>): string {
  return String((body.error as { code?: string } | undefined)?.code ?? "");
}

describe("P0.8 — AUTH: deployment API keys", () => {
  it("refuses a missing API key", async () => {
    const backend = newBackend();
    const { deployment } = await infrastructure(backend, ALICE, "Auth Agent");
    const response = await runOverHttp(backend, String(deployment.deploymentId));
    expect(response.status).toBe(401);
    expect(errorCode(response.body)).toBe("API_KEY_INVALID");
  });

  it("refuses an invalid API key", async () => {
    const backend = newBackend();
    const { deployment } = await infrastructure(backend, ALICE, "Auth Agent");
    const response = await runOverHttp(
      backend,
      String(deployment.deploymentId),
      WELL_FORMED_BUT_UNKNOWN,
    );
    expect(response.status).toBe(401);
    expect(errorCode(response.body)).toBe("API_KEY_INVALID");
  });

  it("refuses a revoked API key", async () => {
    const backend = newBackend();
    const { client, deployment, key } = await infrastructure(backend, ALICE, "Auth Agent");

    // The key works before it is revoked...
    const before = await runOverHttp(backend, String(deployment.deploymentId), key.apiKey);
    expect(before.status).toBe(200);

    await client.mutation(api.apiKeys.revoke, { apiKeyId: key.apiKeyId });

    const after = await runOverHttp(backend, String(deployment.deploymentId), key.apiKey);
    expect(after.status).toBe(401);
    expect(errorCode(after.body)).toBe("API_KEY_REVOKED");
  });

  it("refuses a key used against a deployment it is not scoped to", async () => {
    const backend = newBackend();
    const first = await infrastructure(backend, ALICE, "Scoped Agent");
    const second = await infrastructure(backend, ALICE, "Other Scoped Agent");

    const response = await runOverHttp(
      backend,
      String(second.deployment.deploymentId),
      first.key.apiKey,
    );
    expect(response.status).toBe(403);
    expect(errorCode(response.body)).toBe("API_KEY_SCOPE_INVALID");
  });
});

describe("P0.8 — AUTHORIZATION: user A → user B is always denied", () => {
  it("denies user A every access path to user B's resources", async () => {
    const backend = newBackend();
    const alice = await infrastructure(backend, ALICE, "Alice Private Agent");
    const bob = await infrastructure(backend, BOB, "Bob Private Agent");

    // Alice produces a real execution through her own deployment.
    const aliceRun = await runOverHttp(
      backend,
      String(alice.deployment.deploymentId),
      alice.key.apiKey,
    );
    expect(aliceRun.status).toBe(200);
    const aliceExecutionId = String(aliceRun.body.executionId);

    // ── deployment: A's key never opens B's deployment ──
    const crossDeployment = await runOverHttp(
      backend,
      String(alice.deployment.deploymentId),
      bob.key.apiKey,
    );
    expect(crossDeployment.status).toBe(403);
    expect(errorCode(crossDeployment.body)).toBe("API_KEY_SCOPE_INVALID");

    // ── execution: unreadable by id, by query AND through the status API ──
    expect(
      await bob.client.query(api.executions.get, {
        executionId: aliceExecutionId as never,
      }),
    ).toBeNull();
    const bobRuns = await bob.client.query(api.executions.listByUser, {});
    expect(bobRuns.map((row) => String(row._id))).not.toContain(aliceExecutionId);
    const crossStatus = await backend.fetch(`/v1/executions/${aliceExecutionId}`, {
      headers: { authorization: `Bearer ${bob.key.apiKey}` },
    });
    expect(crossStatus.status).toBe(404);

    // ── export: B cannot package A's agent (nor see the deployment) ──
    await expect(
      bob.client.action(api.agentPackages.build, { agentId: alice.agentId, version: 1 }),
    ).rejects.toThrow(/NOT_FOUND/);
    expect(
      await bob.client.query(api.deployments.get, {
        deploymentId: alice.deployment.deploymentId,
      }),
    ).toBeNull();
    expect(await bob.client.query(api.agents.get, { agentId: alice.agentId })).toBeNull();

    // ── approval: neither readable nor decidable ──
    await expect(
      bob.client.query(api.approvals.listByExecution, {
        executionId: aliceExecutionId as never,
      }),
    ).rejects.toThrow(/NOT_FOUND/);
    await expect(
      bob.client.action(api.runtime.resumeAfterApproval, {
        executionId: aliceExecutionId as never,
        approved: true,
      }),
    ).rejects.toThrow(/NOT_FOUND/);
    await expect(
      bob.client.query(api.approvalNotifications.listByExecution, {
        executionId: aliceExecutionId as never,
      }),
    ).rejects.toThrow(/NOT_FOUND/);

    // Alice still owns everything.
    expect(
      await alice.client.query(api.executions.get, {
        executionId: aliceExecutionId as never,
      }),
    ).not.toBeNull();
    expect(await alice.client.query(api.agents.get, { agentId: alice.agentId })).not.toBeNull();
  });
});

describe("P0.8 — SECRETS: a credential never leaves its owner", () => {
  it("keeps the plaintext out of the database and out of other accounts", async () => {
    const backend = newBackend();
    const alice = backend.withIdentity(ALICE);
    const bob = backend.withIdentity(BOB);
    const { agentId } = await createAgent(backend, ALICE, {
      name: "Secret Keeper",
      tools: [{ toolId: "http_api", toolName: "HTTP API" }],
      mode: "read-create",
    });

    await alice.mutation(api.settings.save, {
      llmProvider: "openai",
      llmApiKey: ALICE_KEY,
      llmMode: "live",
    });

    const dump = await backend.run(async (ctx) =>
      JSON.stringify(await ctx.db.query("secrets").collect()),
    );
    expect(dump).not.toContain(ALICE_KEY);
    expect(await alice.query(api.settings.get, {})).toHaveProperty("hasApiKey", true);

    // Another account sees neither the value nor even the secret's existence.
    const bobSettings = await bob.query(api.settings.get, {});
    expect(bobSettings?.hasApiKey).toBe(false);
    expect(JSON.stringify(bobSettings)).not.toContain(ALICE_KEY);
    expect(await bob.query(api.secretStore.list, {})).toHaveLength(0);
    expect(JSON.stringify(await bob.query(api.secretStore.status, {}))).not.toContain(ALICE_KEY);

    // Nothing in the agent definition or the public API surface echoes it.
    const agent = await alice.query(api.agents.get, { agentId });
    expect(JSON.stringify(agent)).not.toContain(ALICE_KEY);
  });
});

describe("P0.8 — RUNTIME enforcement", () => {
  it("blocks a tool that is not part of the agent's configuration", async () => {
    const effect = await startJsonServer({ value: "UNAUTHORIZED_TOOL_1120" });
    const provider = await startProvider([
      JSON.stringify({
        reasoning: "Try an undeclared tool",
        toolId: "web_search",
        toolInput: { query: "anything" },
      }),
      JSON.stringify({ reasoning: "Done", finalOutput: "Asked for an unavailable tool." }),
    ]);
    const backend = newBackend();
    const { client, agentId } = await createAgent(backend, ALICE, {
      name: "Declared Tools Only",
      tools: [{ toolId: "http_api", toolName: "HTTP API" }],
      mode: "read-create",
    });
    await client.mutation(api.settings.save, {
      llmProvider: "openai-compatible",
      llmBaseUrl: provider.baseUrl,
      llmModel: "gpt-4o-mini",
      llmApiKey: "sk-p0-runtime",
      llmMode: "live",
    });

    try {
      const result = await client.action(api.runtime.executeAgent, {
        agentId,
        input: "Use whatever tool you need.",
      });
      const execution = await client.query(api.executions.get, {
        executionId: result.executionId,
      });
      const errorStep = execution?.steps.find((s) => s.type === "error");
      expect(String(errorStep?.output ?? "")).toContain("TOOL_NOT_AUTHORIZED");
      expect(effect.hits).toBe(0);
    } finally {
      await provider.close();
      await effect.close();
    }
  });

  it("refuses an invalid tool call instead of inventing arguments", async () => {
    const effect = await startJsonServer({ value: "INVALID_ARGS_4423" });
    const provider = await startProvider([
      JSON.stringify({
        reasoning: "Call the API without arguments",
        toolId: "http_api",
        toolInput: {},
      }),
      JSON.stringify({ reasoning: "Done", finalOutput: "The call was refused." }),
    ]);
    const backend = newBackend();
    const { client, agentId } = await createAgent(backend, ALICE, {
      name: "Argument Validator",
      tools: [{ toolId: "http_api", toolName: "HTTP API" }],
      mode: "read-create",
    });
    await client.mutation(api.settings.save, {
      llmProvider: "openai-compatible",
      llmBaseUrl: provider.baseUrl,
      llmModel: "gpt-4o-mini",
      llmApiKey: "sk-p0-runtime",
      llmMode: "live",
    });

    try {
      const result = await client.action(api.runtime.executeAgent, {
        agentId,
        input: `Call ${effect.url("/never")} with no arguments.`,
      });
      const execution = await client.query(api.executions.get, {
        executionId: result.executionId,
      });
      const errorStep = execution?.steps.find((s) => s.type === "error");
      expect(String(errorStep?.output ?? "")).toContain("url");
      // The failure went back to the model, and no request was ever attempted.
      expect(effect.hits).toBe(0);
      expect(provider.requests).toHaveLength(2);
    } finally {
      await provider.close();
      await effect.close();
    }
  });

  it("feeds the real tool observation back to the model", async () => {
    const canary = "OBSERVATION_CANARY_6612";
    const effect = await startJsonServer({ value: canary });
    const provider = await startProvider([
      JSON.stringify({
        reasoning: "Read the API",
        toolId: "http_api",
        toolInput: { method: "GET", url: effect.url("/data") },
      }),
      JSON.stringify({ reasoning: "Reported", finalOutput: "The API was read." }),
    ]);
    const backend = newBackend();
    const { client, agentId } = await createAgent(backend, ALICE, {
      name: "Observation Runner",
      tools: [{ toolId: "http_api", toolName: "HTTP API" }],
      mode: "read-create",
    });
    await client.mutation(api.settings.save, {
      llmProvider: "openai-compatible",
      llmBaseUrl: provider.baseUrl,
      llmModel: "gpt-4o-mini",
      llmApiKey: "sk-p0-runtime",
      llmMode: "live",
    });

    try {
      const result = await client.action(api.runtime.executeAgent, {
        agentId,
        input: "Read the API.",
      });
      expect(result.status).toBe("completed");
      expect(effect.hits).toBe(1);

      // The SECOND model turn carries the observation — proof the loop closed.
      expect(provider.requests).toHaveLength(2);
      const secondTurn = provider.requests[1].messages.map((m) => `${m.role}:${m.content}`).join("\n");
      expect(secondTurn).toContain(canary);

      const execution = await client.query(api.executions.get, {
        executionId: result.executionId,
      });
      const observation = execution?.steps.find((s) => s.type === "observation");
      expect(String(observation?.output ?? "")).toContain(canary);
    } finally {
      await provider.close();
      await effect.close();
    }
  });

  it("enforces the maximum number of iterations", async () => {
    const effect = await startJsonServer({ value: "LOOP_GUARD_7788" });
    // A model that never finishes: it asks for a tool on every single turn.
    const provider = await startProvider([
      JSON.stringify({
        reasoning: "Call again",
        toolId: "http_api",
        toolInput: { method: "GET", url: effect.url("/again") },
      }),
    ]);
    const backend = newBackend();
    const { client, agentId } = await createAgent(backend, ALICE, {
      name: "Runaway Agent",
      tools: [{ toolId: "http_api", toolName: "HTTP API" }],
      mode: "read-create",
    });
    await client.mutation(api.settings.save, {
      llmProvider: "openai-compatible",
      llmBaseUrl: provider.baseUrl,
      llmModel: "gpt-4o-mini",
      llmApiKey: "sk-p0-runtime",
      llmMode: "live",
    });

    try {
      let thrown = "";
      try {
        await client.action(api.runtime.executeAgent, { agentId, input: "Never stop." });
      } catch (err) {
        thrown = err instanceof Error ? err.message : String(err);
      }
      expect(thrown).toContain("MAX_ITERATIONS");

      // The loop stopped at the compiled limit instead of running unbounded.
      const MAX_ITERATIONS = 12;
      expect(provider.requests.length).toBe(MAX_ITERATIONS);
      expect(effect.hits).toBe(MAX_ITERATIONS);

      const executions = await client.query(api.executions.listByUser, {});
      const failed = executions.find((row) => row.status === "failed");
      expect(failed?.error?.code).toBe("MAX_ITERATIONS");
    } finally {
      await provider.close();
      await effect.close();
    }
  });

  it("produces exactly one side effect for a duplicated approval", async () => {
    const effect = await startJsonServer({ value: "ONE_EFFECT_5589" });
    const provider = await startProvider([
      JSON.stringify({
        reasoning: "Perform the gated action",
        toolId: "http_api",
        toolInput: { method: "GET", url: effect.url("/gated") },
        requiresApproval: true,
      }),
      JSON.stringify({ reasoning: "Done", finalOutput: "Gated action handled." }),
    ]);
    const backend = newBackend();
    const { client, agentId } = await createAgent(backend, ALICE, {
      name: "Once Only",
      tools: [{ toolId: "http_api", toolName: "HTTP API" }],
      mode: "read-create",
      requiresApproval: ["HTTP API"],
    });
    await client.mutation(api.settings.save, {
      llmProvider: "openai-compatible",
      llmBaseUrl: provider.baseUrl,
      llmModel: "gpt-4o-mini",
      llmApiKey: "sk-p0-runtime",
      llmMode: "live",
    });

    try {
      const paused = await client.action(api.runtime.executeAgent, {
        agentId,
        input: "Do the gated action.",
      });
      expect(paused.status).toBe("waiting_approval");
      expect(effect.hits).toBe(0);

      const first = await client.action(api.runtime.resumeAfterApproval, {
        executionId: paused.executionId,
        approved: true,
      });
      const second = await client.action(api.runtime.resumeAfterApproval, {
        executionId: paused.executionId,
        approved: true,
      });
      expect(first.status).toBe("completed");
      expect((second as { duplicate?: boolean }).duplicate).toBe(true);
      expect(effect.hits).toBe(1);
    } finally {
      await provider.close();
      await effect.close();
    }
  });
});
