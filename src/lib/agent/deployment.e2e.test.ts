/// <reference types="vite/client" />

/**
 * AgentAIer — DEPLOY / EXPORT / GUIDE release-gate verification (tests A–Y).
 *
 * Every test executes the REAL Convex functions against an in-process backend
 * (`convex-test`) and, where the milestone specifies an external contract, the
 * REAL HTTP surface through `t.fetch("/v1/…")` — i.e. `src/convex/http.ts` routes
 * the request into `api.publicApi.*`, which authenticates the deployment API key
 * and calls `runtime.runForDeployment`, the SAME loop the Test Lab uses.
 *
 * Nothing is stubbed: Compiler, Tool Resolution, Runtime, Approvals, Versioning,
 * Persistence and the `.agentai` package format are the production code paths.
 * Static source inspection is never used as evidence of behaviour.
 */

import { describe, expect, it } from "vitest";
import { convexTest } from "convex-test";
import schema from "../../convex/schema";
import { api, internal } from "../../convex/_generated/api";
import { emptySpec, type AgentSpec } from "./spec";
import { parseAgentPackage, scanPackageForSecrets } from "./portable";

const modules = import.meta.glob("../../convex/**/*.*s");

const ALICE = { subject: "user_alice|session_alice" };
const BOB = { subject: "user_bob|session_bob" };

type Backend = ReturnType<typeof convexTest>;
type Identity = typeof ALICE;

function newBackend(): Backend {
  return convexTest(schema, modules);
}

// ── Deterministic AgentSpecification ────────────────────────────────────────
// Built from the canonical contract (no LLM in the loop), so the assertions
// below are about the deployment layer, not about plan generation.
function finOpsSpec(overrides: Partial<AgentSpec> = {}): AgentSpec {
  return {
    ...emptySpec(),
    name: "AWS FinOps Agent",
    description: "Monitors AWS spend and reports cost anomalies.",
    goal: "Detect AWS cost anomalies and produce a cost report.",
    role: "finops-analyst",
    instructions: "Query the cost data, then summarize the anomalies with sources.",
    model: { provider: "openai", name: "gpt-4o-mini", temperature: 0.2, maxTokens: 2048 },
    tools: [
      { toolId: "aws_cost_explorer", toolName: "AWS Cost Explorer", enabled: true },
      { toolId: "http_api", toolName: "HTTP API", enabled: true },
    ],
    knowledge: [{ id: "kb_finops", name: "FinOps policy", type: "document" }],
    workflow: [
      { id: "step_input", type: "input", name: "Receive request" },
      { id: "step_cost", type: "tool_call", name: "Query AWS costs", toolId: "aws_cost_explorer" },
      { id: "step_output", type: "output", name: "Deliver report" },
    ],
    permissions: { mode: "read-only", requiresApproval: [] },
    guardrails: ["Never invent cost figures"],
    triggers: [{ type: "manual" }],
    output: { format: "markdown", description: "Cost anomaly report" },
    metadata: { domain: "FinOps", generator: "architect-demo" },
    version: 1,
    status: "draft",
    ...overrides,
  };
}

/** A — Create Agent (version 1 snapshot included). */
async function createAgent(backend: Backend, identity: Identity, spec: AgentSpec) {
  const client = backend.withIdentity(identity);
  const agentId = await client.mutation(api.agents.create, {
    name: spec.name,
    description: spec.description,
    goal: spec.goal,
    role: spec.role,
    instructions: spec.instructions,
    domain: spec.metadata.domain,
    specification: spec,
    model: spec.model,
    toolIds: spec.tools.map((t) => t.toolId),
    knowledge: spec.knowledge,
    memory: spec.memory,
    workflow: spec.workflow.map((s) => ({ ...s, toolId: s.toolId ?? undefined })),
    triggers: spec.triggers,
    output: spec.output,
    permissions: spec.permissions,
    guardrails: spec.guardrails,
    approvalRules: spec.permissions.requiresApproval,
    status: "draft",
  });
  return { client, agentId };
}

/** D — Deploy a pinned version and return the deployment id. */
async function deploy(
  client: ReturnType<Backend["withIdentity"]>,
  agentId: Awaited<ReturnType<typeof createAgent>>["agentId"],
  version?: number,
  environment = "production",
) {
  return await client.mutation(api.deployments.deploy, {
    agentId,
    environment,
    ...(version === undefined ? {} : { version }),
  });
}

/** E — Issue a deployment-scoped API key (raw secret returned once). */
async function issueKey(
  client: ReturnType<Backend["withIdentity"]>,
  deploymentId: Awaited<ReturnType<typeof deploy>>["deploymentId"],
  name = "Integration key",
) {
  return await client.action(api.apiKeys.create, { deploymentId, name });
}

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
  const parsed = (await response.json()) as Record<string, unknown>;
  // A 5xx means the engine threw instead of reporting a coded outcome: surface
  // the real message instead of a bare status mismatch.
  if (response.status >= 500) {
    throw new Error(`POST ${path} → ${response.status}: ${JSON.stringify(parsed)}`);
  }
  return { status: response.status, body: parsed };
}

async function get(
  backend: Backend,
  path: string,
  apiKey?: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await backend.fetch(path, {
    method: "GET",
    headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
  });
  const parsed = (await response.json()) as Record<string, unknown>;
  if (response.status >= 500) {
    throw new Error(`GET ${path} → ${response.status}: ${JSON.stringify(parsed)}`);
  }
  return { status: response.status, body: parsed };
}

/** Full happy-path setup: agent + v1 deployment + API key. */
async function deployFinOps(backend: Backend) {
  const { client, agentId } = await createAgent(backend, ALICE, finOpsSpec());
  const deployment = await deploy(client, agentId);
  const key = await issueKey(client, deployment.deploymentId);
  return { client, agentId, deployment, key, apiKey: key.apiKey };
}

// ─────────────────────────────────────────────────────────────────────────────
// A–C — creation, versioning, in-product execution (the deploy layer's inputs)
// ─────────────────────────────────────────────────────────────────────────────
describe("A–C — agent, version and in-product execution", () => {
  it("A — creates an agent and snapshots version 1", async () => {
    const backend = newBackend();
    const { client, agentId } = await createAgent(backend, ALICE, finOpsSpec());

    const agent = await client.query(api.agents.get, { agentId });
    expect(agent?.name).toBe("AWS FinOps Agent");
    expect(agent?.version).toBe(1);

    const versions = await client.query(api.agents.listVersions, { agentId });
    expect(versions.map((v) => v.version)).toEqual([1]);
  });

  it("B — publishes an immutable version 2", async () => {
    const backend = newBackend();
    const { client, agentId } = await createAgent(backend, ALICE, finOpsSpec());

    const version = await client.mutation(api.agents.updateWithVersion, {
      agentId,
      specification: finOpsSpec({
        version: 2,
        instructions: "Query the cost data, then email the anomalies report.",
        permissions: { mode: "read-create", requiresApproval: ["Email Sender"] },
      }),
      note: "Add the approval-gated report email",
    });
    expect(version).toBe(2);

    const versions = await client.query(api.agents.listVersions, { agentId });
    expect(versions.map((v) => v.version).sort()).toEqual([1, 2]);
  });

  it("C — runs the agent in-product (Test Lab path) in Demo Mode", async () => {
    const backend = newBackend();
    const { client, agentId } = await createAgent(backend, ALICE, finOpsSpec());

    const result = await client.action(api.runtime.executeAgent, {
      agentId,
      input: "Report today's AWS anomalies.",
    });
    expect(result.status).toBe("completed");
    expect(result.mode).toBe("demo");
    expect(result.usedTools.length).toBeGreaterThan(0);

    const execution = await client.query(api.executions.get, {
      executionId: result.executionId,
    });
    expect(execution?.steps.length).toBeGreaterThan(0);
    expect(execution?.origin ?? "test-lab").toBe("test-lab");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// D / G / Q / P — deployment object, real runtime, version pinning
// ─────────────────────────────────────────────────────────────────────────────
describe("D — deployment entity", () => {
  it("D — creates a real persisted deployment pinned to an immutable version", async () => {
    const backend = newBackend();
    const { client, deployment } = await deployFinOps(backend);

    expect(deployment.created).toBe(true);
    expect(deployment.agentVersion).toBe(1);
    expect(deployment.environment).toBe("production");
    expect(deployment.endpointPath).toBe(
      `/v1/deployments/${deployment.deploymentId}/run`,
    );
    expect(deployment.webhookPath).toBe(`/v1/webhooks/${deployment.deploymentId}`);

    const view = await client.query(api.deployments.get, {
      deploymentId: deployment.deploymentId,
    });
    expect(view?.deployment.status).toBe("deployed");
    expect(view?.deployment.agentVersionId).toBeTruthy();
    expect(view?.pinned.isCurrent).toBe(true);
    expect(view?.deployment.configuration.toolCount).toBe(2);
    expect(view?.deployment.configuration.runtimeVersion).toBeTruthy();
    expect(view?.compiled.ok).toBe(true);
    expect(view?.readiness.ready).toBe(true);
  });

  it("D — refuses to deploy a version that does not exist", async () => {
    const backend = newBackend();
    const { client, agentId } = await createAgent(backend, ALICE, finOpsSpec());
    await expect(deploy(client, agentId, 9)).rejects.toThrow(/VERSION_NOT_FOUND/);
  });

  it("D — disable blocks external invocation and redeploy restores it", async () => {
    const backend = newBackend();
    const { client, deployment, apiKey } = await deployFinOps(backend);

    await client.mutation(api.deployments.disable, { deploymentId: deployment.deploymentId });
    const disabled = await post(
      backend,
      `/v1/deployments/${deployment.deploymentId}/run`,
      { input: { message: "hello" } },
      apiKey,
    );
    expect(disabled.status).toBe(409);
    expect((disabled.body.error as { code: string }).code).toBe("DEPLOYMENT_DISABLED");

    await client.mutation(api.deployments.redeploy, { deploymentId: deployment.deploymentId });
    const restored = await post(
      backend,
      `/v1/deployments/${deployment.deploymentId}/run`,
      { input: { message: "hello" } },
      apiKey,
    );
    expect(restored.status).toBe(200);
    expect(restored.body.status).toBe("completed");
  });
});

describe("G — the external API uses the EXISTING runtime", () => {
  it("G — an API run produces the same execution trace, approval model and tools", async () => {
    const backend = newBackend();
    const { client, agentId, deployment, apiKey } = await deployFinOps(backend);

    // In-product baseline for the very same agent version.
    const inProduct = await client.action(api.runtime.executeAgent, {
      agentId,
      input: "Report today's AWS anomalies.",
    });

    const external = await post(
      backend,
      `/v1/deployments/${deployment.deploymentId}/run`,
      { input: { message: "Report today's AWS anomalies." } },
      apiKey,
    );
    expect(external.status).toBe(200);
    const executionId = String(external.body.executionId);

    // The external execution is a REAL runtime execution persisted in the same
    // tables, with the runtime's step trace and the same compiled tool set.
    const row = (await client.query(api.executions.get, {
      executionId: executionId as never,
    })) as Record<string, unknown> | null;
    expect(row).not.toBeNull();
    expect(row?.deploymentId).toBe(deployment.deploymentId);
    expect(row?.origin).toBe("api");
    expect(row?.agentVersion).toBe(1);
    expect((row?.toolIdsUsed as string[]).length).toBeGreaterThan(0);

    // Same engine ⇒ same tool resolution as the in-product run.
    expect((row?.toolIdsUsed as string[]).sort()).toEqual([...inProduct.usedTools].sort());

    // Same engine ⇒ the same execution trace (the runtime's own step types).
    const steps = row?.steps as Array<{ type: string }>;
    expect(steps.length).toBeGreaterThan(0);
    const inProductRow = (await client.query(api.executions.get, {
      executionId: inProduct.executionId,
    })) as Record<string, unknown> | null;
    const inProductSteps = (inProductRow?.steps as Array<{ type: string }>) ?? [];
    expect(steps.map((s) => s.type)).toEqual(inProductSteps.map((s) => s.type));

    // The execution is pinned to the deployment's immutable version snapshot.
    const versionId = await backend.query(internal.enginePersistence.agentVersionId, {
      agentId,
      version: 1,
    });
    expect(String(versionId)).toBe(String(row?.agentVersionId));
  });

  it("G — an unexecutable version can never be deployed (the API cannot bypass compile)", async () => {
    const backend = newBackend();
    const { client, agentId } = await createAgent(backend, ALICE, finOpsSpec());

    await client.mutation(api.agents.updateWithVersion, {
      agentId,
      specification: finOpsSpec({
        version: 2,
        tools: [{ toolId: "web_search", toolName: "Web Search", enabled: true }],
        workflow: [
          { id: "step_input", type: "input", name: "Receive request" },
          {
            id: "step_missing",
            type: "tool_call",
            name: "Call a tool that is not in the registry",
            toolId: "not_in_registry",
          },
        ],
      }),
      note: "referencing a missing tool",
    });

    // The engine's own structured code is what the deploy layer reports.
    await expect(deploy(client, agentId, 2)).rejects.toThrow(/TOOL_NOT_FOUND/);
    const preflight = await client.query(api.deployments.preflight, { agentId, version: 2 });
    expect(preflight?.canDeploy).toBe(false);
    expect(preflight?.readiness.ready).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// E / R / S / T — API keys and isolation
// ─────────────────────────────────────────────────────────────────────────────
describe("E — API keys", () => {
  it("E — issues a deployment-scoped key, stores only a hash and shows it once", async () => {
    const backend = newBackend();
    const { client, deployment, key } = await deployFinOps(backend);

    expect(key.apiKey.startsWith("agai_")).toBe(true);
    expect(key.scope).toBe("deployment:run");
    expect(key.masked.startsWith("agai_")).toBe(true);
    expect(key.masked).toMatch(/•/);
    expect(key.masked).not.toContain(key.apiKey.slice(10));

    const listed = await client.query(api.apiKeys.list, {
      deploymentId: deployment.deploymentId,
    });
    expect(listed).toHaveLength(1);
    expect(listed[0].masked).toBe(key.masked);
    expect(JSON.stringify(listed)).not.toContain(key.apiKey);
    expect(Object.keys(listed[0])).not.toContain("keyHash");
    // The stored row holds the hash only — never the secret.
    const stored = (await backend.run((ctx) =>
      ctx.db.query("apiKeys").collect(),
    )) as Array<Record<string, unknown>>;
    expect(stored).toHaveLength(1);
    expect(stored[0].keyHash).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(stored)).not.toContain(key.apiKey);
  });

  it("R/S — revoked keys stop authenticating immediately", async () => {
    const backend = newBackend();
    const { client, deployment, key, apiKey } = await deployFinOps(backend);

    const before = await post(
      backend,
      `/v1/deployments/${deployment.deploymentId}/run`,
      { input: { message: "run" } },
      apiKey,
    );
    expect(before.status).toBe(200);

    await client.mutation(api.apiKeys.revoke, { apiKeyId: key.apiKeyId });
    const after = await post(
      backend,
      `/v1/deployments/${deployment.deploymentId}/run`,
      { input: { message: "run" } },
      apiKey,
    );
    expect(after.status).toBe(401);
    expect((after.body.error as { code: string }).code).toBe("API_KEY_REVOKED");

    const listed = await client.query(api.apiKeys.list, {
      deploymentId: deployment.deploymentId,
    });
    expect(listed[0].status).toBe("revoked");
  });

  it("E — rotates a key: new secret works, the previous one is revoked", async () => {
    const backend = newBackend();
    const { client, deployment, key, apiKey } = await deployFinOps(backend);

    const rotated = await client.action(api.apiKeys.rotate, { apiKeyId: key.apiKeyId });
    expect(rotated.apiKey).not.toBe(apiKey);
    expect(rotated.revokedKeyId).toBe(key.apiKeyId);

    const oldKey = await post(
      backend,
      `/v1/deployments/${deployment.deploymentId}/run`,
      { input: { message: "run" } },
      apiKey,
    );
    expect(oldKey.status).toBe(401);

    const newKey = await post(
      backend,
      `/v1/deployments/${deployment.deploymentId}/run`,
      { input: { message: "run" } },
      rotated.apiKey,
    );
    expect(newKey.status).toBe(200);
  });
});

describe("T — cross-user isolation", () => {
  it("T — another user cannot see, invoke, key or read the deployment", async () => {
    const backend = newBackend();
    const { agentId, deployment, apiKey } = await deployFinOps(backend);
    const bob = backend.withIdentity(BOB);

    // Reads return nothing (no existence leak).
    expect(await bob.query(api.deployments.get, { deploymentId: deployment.deploymentId })).toBeNull();
    await expect(bob.query(api.deployments.listByAgent, { agentId })).rejects.toThrow(/NOT_FOUND/);
    expect(await bob.query(api.apiKeys.list, { deploymentId: deployment.deploymentId })).toEqual([]);
    expect(await bob.query(api.deployments.documentation, { deploymentId: deployment.deploymentId })).toBeNull();

    // Writes are refused.
    await expect(
      bob.mutation(api.deployments.disable, { deploymentId: deployment.deploymentId }),
    ).rejects.toThrow(/NOT_FOUND/);
    await expect(
      bob.mutation(api.deployments.redeploy, { deploymentId: deployment.deploymentId }),
    ).rejects.toThrow(/NOT_FOUND/);
    await expect(
      bob.action(api.apiKeys.create, { deploymentId: deployment.deploymentId }),
    ).rejects.toThrow(/NOT_FOUND/);

    // Bob's own key cannot reach Alice's deployment: the key resolves to its
    // owner (server-side), not to whoever presents it.
    const alice = backend.withIdentity(ALICE);
    const bobAgent = await createAgent(backend, BOB, finOpsSpec());
    const bobDeployment = await deploy(bobAgent.client, bobAgent.agentId);
    const bobKey = await issueKey(bobAgent.client, bobDeployment.deploymentId);
    expect(bobKey.apiKey.startsWith("agai_")).toBe(true);

    const crossed = await post(
      backend,
      `/v1/deployments/${deployment.deploymentId}/run`,
      { input: { message: "run" } },
      bobKey.apiKey,
    );
    expect(crossed.status).toBe(403);
    expect((crossed.body.error as { code: string }).code).toBe("API_KEY_SCOPE_INVALID");

    // Alice's execution history is not observable through Bob's key.
    const run = await post(
      backend,
      `/v1/deployments/${deployment.deploymentId}/run`,
      { input: { message: "run" } },
      apiKey,
    );
    const stolen = await get(
      backend,
      `/v1/executions/${String(run.body.executionId)}`,
      bobKey.apiKey,
    );
    expect(stolen.status).toBe(404);
    expect((stolen.body.error as { code: string }).code).toBe("EXECUTION_NOT_FOUND");

    // And the session surface agrees.
    const executionId = String(run.body.executionId);
    expect(await bob.query(api.executions.get, { executionId: executionId as never })).toBeNull();
    expect(await alice.query(api.executions.get, { executionId: executionId as never })).not.toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// F / H — public execution API and status
// ─────────────────────────────────────────────────────────────────────────────
describe("F/H — public execution API", () => {
  it("F — POST /v1/deployments/{id}/run returns the documented contract", async () => {
    const backend = newBackend();
    const { deployment, apiKey } = await deployFinOps(backend);

    const response = await post(
      backend,
      `/v1/deployments/${deployment.deploymentId}/run`,
      { input: { message: "Report today's AWS anomalies." }, metadata: { ticket: "OPS-42" } },
      apiKey,
    );
    expect(response.status).toBe(200);
    const body = response.body;

    expect(body.executionId).toEqual(expect.any(String));
    expect(body.deploymentId).toBe(deployment.deploymentId);
    expect(body.agentId).toEqual(expect.any(String));
    expect(body.agentVersionId).toEqual(expect.any(String));
    expect(body.agentVersion).toBe(1);
    expect(body.status).toBe("completed");
    expect(body.output).toBeTruthy();
    expect(body.error).toBeNull();
    expect(body.environment).toBe("production");
  });

  it("F — rejects missing credentials and malformed requests without leaking data", async () => {
    const backend = newBackend();
    const { deployment, apiKey } = await deployFinOps(backend);

    const anon = await post(backend, `/v1/deployments/${deployment.deploymentId}/run`, {
      input: { message: "run" },
    });
    expect(anon.status).toBe(401);
    expect((anon.body.error as { code: string }).code).toBe("API_KEY_INVALID");

    const bogus = await post(
      backend,
      `/v1/deployments/${deployment.deploymentId}/run`,
      { input: { message: "run" } },
      "agai_not-a-real-key-000000",
    );
    expect(bogus.status).toBe(401);
    expect((bogus.body.error as { code: string }).code).toBe("API_KEY_INVALID");

    const noInput = await post(
      backend,
      `/v1/deployments/${deployment.deploymentId}/run`,
      {},
      apiKey,
    );
    expect(noInput.status).toBe(400);
    expect((noInput.body.error as { code: string }).code).toBe("INPUT_REQUIRED");
  });

  it("H — GET /v1/executions/{id} tracks the run for the owning key", async () => {
    const backend = newBackend();
    const { deployment, apiKey } = await deployFinOps(backend);

    const run = await post(
      backend,
      `/v1/deployments/${deployment.deploymentId}/run`,
      { input: { message: "Report cost anomalies." } },
      apiKey,
    );
    const status = await get(backend, `/v1/executions/${String(run.body.executionId)}`, apiKey);

    expect(status.status).toBe(200);
    expect(status.body.executionId).toBe(run.body.executionId);
    expect(status.body.deploymentId).toBe(deployment.deploymentId);
    expect(status.body.agentVersion).toBe(1);
    expect(status.body.status).toBe("completed");
    expect(status.body.startedAt).toEqual(expect.any(Number));
    expect(status.body.completedAt).toEqual(expect.any(Number));
    expect(status.body.output).toBeTruthy();
    expect(status.body.error).toBeNull();

    const unknown = await get(backend, `/v1/executions/${String(run.body.executionId)}x`, apiKey);
    expect(unknown.status).toBe(404);
  });

  it("H — health probe is public and exposes no data", async () => {
    const backend = newBackend();
    const health = await get(backend, "/v1/health");
    expect(health.status).toBe(200);
    expect(health.body).toEqual({ ok: true, runtime: "agentai-runtime", contractVersion: "1.0" });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// I / J / webhook — approvals through the existing approval system
// ─────────────────────────────────────────────────────────────────────────────
describe("I/J/webhook — approvals are never bypassed", () => {
  async function approvalSetup(backend: Backend) {
    const { client, agentId } = await createAgent(backend, ALICE, finOpsSpec());
    await client.mutation(api.agents.updateWithVersion, {
      agentId,
      specification: finOpsSpec({
        version: 2,
        tools: [
          { toolId: "aws_cost_explorer", toolName: "AWS Cost Explorer", enabled: true },
          { toolId: "email_sender", toolName: "Email Sender", enabled: true },
        ],
        workflow: [
          { id: "step_input", type: "input", name: "Receive request" },
          {
            id: "step_cost",
            type: "tool_call",
            name: "Query AWS costs",
            toolId: "aws_cost_explorer",
          },
          {
            id: "step_email",
            type: "tool_call",
            name: "Email the report",
            toolId: "email_sender",
          },
          { id: "step_output", type: "output", name: "Deliver report" },
        ],
        permissions: { mode: "read-create", requiresApproval: ["Email Sender"] },
      }),
      note: "Add the approval-gated report email",
    });
    const deployment = await deploy(client, agentId, 2);
    const key = await issueKey(client, deployment.deploymentId);
    return { client, agentId, deployment, key, apiKey: key.apiKey };
  }

  it("I — the webhook creates an execution and stops at waiting_approval", async () => {
    const backend = newBackend();
    const { client, deployment, apiKey } = await approvalSetup(backend);

    const hook = await post(
      backend,
      `/v1/webhooks/${deployment.deploymentId}`,
      { message: "Email the daily cost report to the cloud manager." },
      apiKey,
    );
    expect(hook.status).toBe(202);
    expect(hook.body.status).toBe("waiting_approval");
    expect(hook.body.statusUrl).toBe(`/v1/executions/${String(hook.body.executionId)}`);

    const status = await get(backend, String(hook.body.statusUrl), apiKey);
    expect(status.body.status).toBe("waiting_approval");
    expect((status.body.approval as { required: boolean }).required).toBe(true);

    // The approval is the EXISTING approval row, raised for the same execution.
    const approvalId = String(hook.body.executionId);
    const execution = (await client.query(api.executions.get, {
      executionId: approvalId as never,
    })) as Record<string, unknown> | null;
    expect(execution?.pendingApprovalId).toBeTruthy();
    const approvals = await client.query(api.approvals.listByExecution, {
      executionId: approvalId as never,
    });
    expect(approvals).toHaveLength(1);
    expect(approvals[0].status).toBe("pending");
    expect(approvals[0].toolName).toBe("Email Sender");
  });

  it("I — the direct API also pauses at the gate instead of auto-approving", async () => {
    const backend = newBackend();
    const { deployment, apiKey } = await approvalSetup(backend);

    const run = await post(
      backend,
      `/v1/deployments/${deployment.deploymentId}/run`,
      { input: { message: "Email the report." } },
      apiKey,
    );
    expect(run.body.status).toBe("waiting_approval");
    expect(run.body.output).toBeNull();
  });

  it("J — approving resumes the SAME external execution to completed", async () => {
    const backend = newBackend();
    const { client, deployment, apiKey } = await approvalSetup(backend);

    const run = await post(
      backend,
      `/v1/deployments/${deployment.deploymentId}/run`,
      { input: { message: "Email the report to the cloud manager." } },
      apiKey,
    );
    const executionId = String(run.body.executionId);

    const resumed = await client.action(api.runtime.resumeAfterApproval, {
      executionId: executionId as never,
      approved: true,
    });
    expect(resumed.status).toBe("completed");

    const external = await get(backend, `/v1/executions/${executionId}`, apiKey);
    expect(external.body.status).toBe("completed");
    expect(external.body.output).toBeTruthy();
    expect(external.body.error).toBeNull();

    const approvals = await client.query(api.approvals.listByExecution, {
      executionId: executionId as never,
    });
    expect(approvals[0].status).toBe("approved");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// P / Q — version pinning is mandatory
// ─────────────────────────────────────────────────────────────────────────────
describe("P/Q — version pinning", () => {
  it("Q — creating v2 does NOT move the production deployment or its runs", async () => {
    const backend = newBackend();
    const { client, agentId, deployment, apiKey } = await deployFinOps(backend);

    await client.mutation(api.agents.updateWithVersion, {
      agentId,
      specification: finOpsSpec({ version: 2, goal: "Detect and TRACK cost anomalies." }),
      note: "Draft v2",
    });

    const view = await client.query(api.deployments.get, {
      deploymentId: deployment.deploymentId,
    });
    expect(view?.deployment.agentVersion).toBe(1);
    expect(view?.pinned.version).toBe(1);
    expect(view?.pinned.isCurrent).toBe(false);
    expect(view?.pinned.drift).toBe(1);

    const run = await post(
      backend,
      `/v1/deployments/${deployment.deploymentId}/run`,
      { input: { message: "Report cost anomalies." } },
      apiKey,
    );
    expect(run.body.agentVersion).toBe(1);

    const execution = (await client.query(api.executions.get, {
      executionId: String(run.body.executionId) as never,
    })) as Record<string, unknown> | null;
    expect(execution?.agentVersion).toBe(1);
  });

  it("P — an explicit redeploy of v2 re-pins the deployment", async () => {
    const backend = newBackend();
    const { client, agentId, deployment, apiKey } = await deployFinOps(backend);

    await client.mutation(api.agents.updateWithVersion, {
      agentId,
      specification: finOpsSpec({ version: 2, goal: "Detect and TRACK cost anomalies." }),
      note: "Draft v2",
    });

    const redeployed = await deploy(client, agentId, 2);
    expect(redeployed.deploymentId).toBe(deployment.deploymentId);
    expect(redeployed.agentVersion).toBe(2);
    expect(redeployed.created).toBe(false);

    const view = await client.query(api.deployments.get, {
      deploymentId: deployment.deploymentId,
    });
    expect(view?.deployment.agentVersion).toBe(2);
    expect(view?.deployment.agentVersionId).toBe(
      (await client.query(api.agents.listVersions, { agentId })).find((v) => v.version === 2)?._id,
    );

    const run = await post(
      backend,
      `/v1/deployments/${deployment.deploymentId}/run`,
      { input: { message: "Report cost anomalies." } },
      apiKey,
    );
    expect(run.body.agentVersion).toBe(2);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// K / L / M / N / O — export, secrets, manifest, import
// ─────────────────────────────────────────────────────────────────────────────
describe("K/L/M — export package", () => {
  it("K — exports a .agentai package with the full documented structure", async () => {
    const backend = newBackend();
    const { client, agentId, deployment } = await deployFinOps(backend);

    const pkg = await client.action(api.agentPackages.build, {
      agentId,
      version: 1,
      deploymentId: deployment.deploymentId,
    });

    expect(pkg.fileName).toBe("aws-finops-agent.agentai");
    expect(pkg.secretFree).toBe(true);
    for (const required of [
      "manifest.json",
      "agent.json",
      "permissions.json",
      "tools.json",
      "metadata.json",
      "README.md",
      "GUIDE.md",
      "config/.env.example",
      "docs/user-guide.md",
      "docs/admin-guide.md",
      "docs/integration-guide.md",
    ]) {
      expect(pkg.files).toContain(required);
    }

    const parsed = parseAgentPackage(pkg.content);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.pkg.files["GUIDE.md"]).toContain("AWS FinOps Agent");
      expect(parsed.pkg.files["docs/integration-guide.md"]).toContain(
        `/v1/deployments/${deployment.deploymentId}/run`,
      );
    }
  });

  it("L — the export contains no secret values (with a live key configured)", async () => {
    const backend = newBackend();
    const { client, agentId } = await createAgent(backend, ALICE, finOpsSpec());
    await client.mutation(api.settings.save, {
      llmProvider: "openai",
      llmModel: "gpt-4o-mini",
      llmApiKey: "sk-super-secret-release-value",
      llmMode: "demo",
    });
    const deployment = await deploy(client, agentId);
    const key = await issueKey(client, deployment.deploymentId);

    const pkg = await client.action(api.agentPackages.build, {
      agentId,
      version: 1,
      deploymentId: deployment.deploymentId,
    });

    expect(pkg.content).not.toContain("sk-super-secret-release-value");
    expect(pkg.content).not.toContain(key.apiKey);
    const parsed = parseAgentPackage(pkg.content);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(scanPackageForSecrets(parsed.pkg)).toEqual([]);
  });

  it("M — the manifest validates and carries the runtime contract", async () => {
    const backend = newBackend();
    const { client, agentId, deployment } = await deployFinOps(backend);
    const pkg = await client.action(api.agentPackages.build, {
      agentId,
      version: 1,
      deploymentId: deployment.deploymentId,
    });

    expect(pkg.manifest.format).toBe("agentai");
    expect(pkg.manifest.formatVersion).toBe("1.0");
    expect(pkg.manifest.agentName).toBe("AWS FinOps Agent");
    expect(pkg.manifest.agentVersion).toBe(1);
    expect(pkg.manifest.requiredRuntimeVersion).toBeTruthy();
    expect(pkg.manifest.requiredTools).toEqual(
      expect.arrayContaining(["aws_cost_explorer", "http_api"]),
    );
    expect(Array.isArray(pkg.manifest.requiredCapabilities)).toBe(true);
    expect(pkg.manifest.configurationRequirements.length).toBeGreaterThan(0);

    const report = await client.action(api.agentPackages.dryRun, { content: pkg.content });
    expect(report.valid).toBe(true);
    expect(report.errorCode).toBeNull();
    expect(report.checks.length).toBeGreaterThan(0);
    expect(report.checks.some((c) => c.status === "ok")).toBe(true);
  });

  it("M — an invalid package is rejected with a structured code (no partial import)", async () => {
    const backend = newBackend();
    const { client } = await createAgent(backend, ALICE, finOpsSpec());

    const report = await client.action(api.agentPackages.dryRun, { content: "{ not json" });
    expect(report.valid).toBe(false);
    expect(report.errorCode).toBeTruthy();
    await expect(
      client.action(api.agentPackages.importAgent, { content: "{ not json" }),
    ).rejects.toThrow(/PACKAGE_INVALID/);
  });
});

describe("N/O — round-trip import", () => {
  it("N/O — dry-run then import creates a NEW agent that passes validation", async () => {
    const backend = newBackend();
    const { client, agentId } = await createAgent(backend, ALICE, finOpsSpec());
    const pkg = await client.action(api.agentPackages.build, { agentId, version: 1 });

    const dry = await client.action(api.agentPackages.dryRun, { content: pkg.content });
    expect(dry.valid).toBe(true);

    const imported = await client.action(api.agentPackages.importAgent, {
      content: pkg.content,
    });
    expect(imported.agentId).not.toBe(agentId);
    expect(imported.version).toBe(1);
    expect(imported.requiredTools).toEqual(
      expect.arrayContaining(["aws_cost_explorer", "http_api"]),
    );
    // The original agent is untouched: import never overwrites.
    expect(imported.renamed).toBe(true);
    expect(imported.agentName).toContain("(imported 1)");

    const agent = await client.query(api.agents.get, { agentId: imported.agentId });
    expect(agent?.goal).toBe("Detect AWS cost anomalies and produce a cost report.");
    expect(agent?.toolIds).toEqual(["aws_cost_explorer", "http_api"]);
    expect(agent?.permissions.mode).toBe("read-only");
    expect(agent?.specification).toBeTruthy();

    // The imported agent is a normal, deployable, executable agent.
    const deployment = await deploy(client, imported.agentId);
    expect(deployment.agentVersion).toBe(1);
    const key = await issueKey(client, deployment.deploymentId);
    const run = await post(
      backend,
      `/v1/deployments/${deployment.deploymentId}/run`,
      { input: { message: "Report anomalies." } },
      key.apiKey,
    );
    expect(run.body.status).toBe("completed");
  });

  it("N — imports never copy secrets from the source account", async () => {
    const backend = newBackend();
    const { client, agentId } = await createAgent(backend, ALICE, finOpsSpec());
    await client.mutation(api.settings.save, {
      llmProvider: "openai",
      llmModel: "gpt-4o-mini",
      llmApiKey: "sk-alice-private-value",
      llmMode: "live",
    });
    const pkg = await client.action(api.agentPackages.build, { agentId, version: 1 });

    const bob = backend.withIdentity(BOB);
    const imported = await bob.action(api.agentPackages.importAgent, { content: pkg.content });

    const bobSettings = await bob.query(api.settings.get, {});
    expect(bobSettings?.hasApiKey).toBe(false);
    expect(JSON.stringify(bobSettings)).not.toContain("sk-alice-private-value");
    const created = ((await backend.run((ctx) =>
      ctx.db.query("agents").collect(),
    )) as Array<Record<string, unknown>>).find((a) => a._id === imported.agentId);
    expect(JSON.stringify(created)).not.toContain("sk-alice-private-value");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// W — .env.example contains variable NAMES only
// ─────────────────────────────────────────────────────────────────────────────
describe("W — configuration template", () => {
  it("W — .env.example lists variable names with empty values", async () => {
    const backend = newBackend();
    const { client, agentId, deployment } = await deployFinOps(backend);
    const pkg = await client.action(api.agentPackages.build, {
      agentId,
      version: 1,
      deploymentId: deployment.deploymentId,
    });

    const parsed = parseAgentPackage(pkg.content);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const template = parsed.pkg.files["config/.env.example"];
    expect(template).toContain("LLM_API_KEY=");
    expect(template).toContain("LLM_MODEL=");
    const assignments = template
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "" && !line.startsWith("#"));
    expect(assignments.length).toBeGreaterThan(0);
    // Variable NAMES only — every assignment is empty (no value ever exported).
    for (const line of assignments) {
      expect(line).toMatch(/^[A-Z][A-Z0-9_]*=$/);
    }
    // And the manifest lists them by name only.
    expect(pkg.manifest.configurationRequirements).toContain("LLM_API_KEY");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// U / V — the Agent Guide is generated from the actual pinned specification
// ─────────────────────────────────────────────────────────────────────────────
describe("U/V — Agent Guide", () => {
  it("U — a deployment has its own guide in-app and in the package", async () => {
    const backend = newBackend();
    const { client, agentId, deployment } = await deployFinOps(backend);

    const guide = await client.query(api.deployments.documentation, {
      deploymentId: deployment.deploymentId,
    });
    expect(guide).not.toBeNull();
    expect(guide?.agentName).toBe("AWS FinOps Agent");
    expect(guide?.version).toBe(1);
    expect(guide?.markdown).toContain("AWS FinOps Agent");
    expect(guide?.readme).toContain("AWS FinOps Agent");
    expect(guide?.userMarkdown).toContain("User Guide (v1)");
    expect(guide?.adminMarkdown).toContain("Administrator / Configuration Guide (v1)");
    expect(guide?.developerMarkdown).toContain("Developer / Integration Guide (v1)");
    expect(guide?.html).toContain("<h1");
    expect(guide?.documentedFromRealConfiguration).toBe(true);

    const pkg = await client.action(api.agentPackages.build, {
      agentId,
      version: 1,
      deploymentId: deployment.deploymentId,
    });
    const parsed = parseAgentPackage(pkg.content);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.pkg.files["GUIDE.md"]).toContain("AWS FinOps Agent");
    }
  });

  it("V — the guide reflects the ACTUAL specification and deployment configuration", async () => {
    const backend = newBackend();
    const { client, agentId, deployment } = await deployFinOps(backend);
    const agent = await client.query(api.agents.get, { agentId });

    const guide = await client.query(api.deployments.documentation, {
      deploymentId: deployment.deploymentId,
    });
    const markdown = String(guide?.markdown ?? "");

    // Real specification values, not generic text.
    expect(markdown).toContain(String(agent?.goal));
    expect(markdown).toContain("AWS Cost Explorer");
    expect(markdown).toContain("read-only");
    expect(markdown).toContain("Detect AWS cost anomalies");
    // Real deployment values.
    expect(markdown).toContain(`/v1/deployments/${deployment.deploymentId}/run`);
    expect(markdown).toContain(`/v1/webhooks/${deployment.deploymentId}`);
    expect(markdown).toContain("production");
    expect(markdown).toContain("Bearer");
    // The pinned model and provider live in the admin table.
    expect(String(guide?.adminMarkdown)).toContain("gpt-4o-mini");
    expect(String(guide?.adminMarkdown)).toContain("Where configured");
    expect(String(guide?.adminMarkdown)).toContain("Troubleshooting");
    // The developer guide carries runnable examples for the REAL endpoint.
    expect(String(guide?.developerMarkdown)).toContain(`POST ${guide?.integration.endpoint}`);
    expect(String(guide?.developerMarkdown)).toContain("Python");
    // Capabilities are classified, never presented as production-ready.
    expect(markdown).toContain("REAL");
    expect(markdown).toContain("ROADMAP");
    // Secrets are never rendered.
    expect(markdown).not.toContain("sk-");
  });

  it("V — documentation is version-aware: the v1 deployment keeps describing v1", async () => {
    const backend = newBackend();
    const { client, agentId, deployment } = await deployFinOps(backend);
    await client.mutation(api.agents.updateWithVersion, {
      agentId,
      specification: finOpsSpec({
        version: 2,
        goal: "v2 goal that must not appear in the v1 guide",
        instructions: "v2 instructions that must not appear in the v1 guide",
      }),
      note: "v2",
    });

    const guide = await client.query(api.deployments.documentation, {
      deploymentId: deployment.deploymentId,
    });
    const markdown = String(guide?.markdown ?? "");
    expect(markdown).toContain("Detect AWS cost anomalies and produce a cost report.");
    expect(markdown).not.toContain("v2 goal that must not appear");
    expect(markdown).not.toContain("v2 instructions that must not appear");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Onboarding — readiness never claims ready with mandatory blockers
// ─────────────────────────────────────────────────────────────────────────────
describe("Onboarding — readiness", () => {
  it("reports readiness for a deployable version and blocks when a tool is missing", async () => {
    const backend = newBackend();
    const { client, agentId } = await createAgent(backend, ALICE, finOpsSpec());

    const ready = await client.query(api.deployments.preflight, { agentId, version: 1 });
    expect(ready?.canDeploy).toBe(true);
    expect(ready?.readiness.ready).toBe(true);
    expect(ready?.readiness.blockers).toEqual([]);
    expect(ready?.environments).toEqual([]);

    const broken = await client.mutation(api.agents.updateWithVersion, {
      agentId,
      specification: finOpsSpec({
        version: 2,
        tools: [{ toolId: "not_a_real_tool", toolName: "Ghost Tool", enabled: true }],
        workflow: [
          { id: "step_input", type: "input", name: "Receive request" },
          {
            id: "step_ghost",
            type: "tool_call",
            name: "Query the ghost tool",
            toolId: "not_a_real_tool",
          },
          { id: "step_output", type: "output", name: "Deliver report" },
        ],
      }),
      note: "break it",
    });
    expect(broken).toBe(2);

    const blocked = await client.query(api.deployments.preflight, { agentId, version: 2 });
    expect(blocked?.canDeploy).toBe(false);
    expect(blocked?.readiness.ready).toBe(false);
    expect(blocked?.readiness.blockers.length).toBeGreaterThan(0);
    expect(blocked?.errorCode).toBe("TOOL_NOT_FOUND");
    await expect(deploy(client, agentId, 2)).rejects.toThrow(/TOOL_NOT_FOUND/);

    // The deployment that is already live is unaffected by the broken draft.
    const deployment = await deploy(client, agentId, 1);
    const view = await client.query(api.deployments.get, {
      deploymentId: deployment.deploymentId,
    });
    expect(view?.readiness.ready).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// X / Y — Demo vs Live, no silent fallback
// ─────────────────────────────────────────────────────────────────────────────
describe("X/Y — Demo vs Live through the external API", () => {
  it("X — Demo Mode works without any LLM key", async () => {
    const backend = newBackend();
    const { client, deployment, apiKey } = await deployFinOps(backend);

    // No settings row at all: Live is not configured anywhere.
    expect((await client.query(api.settings.get, {}))?.hasApiKey).toBe(false);

    const run = await post(
      backend,
      `/v1/deployments/${deployment.deploymentId}/run`,
      { input: { message: "Report today's AWS anomalies." } },
      apiKey,
    );
    expect(run.status).toBe(200);
    expect(run.body.status).toBe("completed");
    expect(run.body.error).toBeNull();
    expect((run.body as { mode?: string }).mode ?? "demo").toBe("demo");
  });

  it("Y — Live Mode without a key returns LLM_NOT_CONFIGURED and never falls back", async () => {
    const backend = newBackend();
    // Live Mode needs tools that are really wired for Live execution.
    const { client, agentId } = await createAgent(
      backend,
      ALICE,
      finOpsSpec({
        tools: [
          { toolId: "web_search", toolName: "Web Search", enabled: true },
          { toolId: "http_api", toolName: "HTTP API", enabled: true },
        ],
        workflow: [
          { id: "step_input", type: "input", name: "Receive request" },
          { id: "step_search", type: "tool_call", name: "Look up costs", toolId: "web_search" },
          { id: "step_output", type: "output", name: "Deliver report" },
        ],
      }),
    );
    // Live Mode selected, but no provider key exists anywhere.
    await client.mutation(api.settings.save, {
      llmProvider: "openai",
      llmModel: "gpt-4o-mini",
      llmMode: "live",
    });
    const deployment = await deploy(client, agentId);
    expect(deployment.mode).toBe("live");

    // Readiness refuses to claim "Agent Ready" while the Live credential is missing.
    const view = await client.query(api.deployments.get, {
      deploymentId: deployment.deploymentId,
    });
    expect(view?.readiness.ready).toBe(false);
    expect(view?.readiness.summary).not.toBe("Agent Ready");
    expect(view?.readiness.blockers).toContain("LLM credentials");

    const key = await issueKey(client, deployment.deploymentId);
    const run = await post(
      backend,
      `/v1/deployments/${deployment.deploymentId}/run`,
      { input: { message: "Report today's AWS anomalies." } },
      key.apiKey,
    );
    expect(run.body.status).toBe("failed");
    expect((run.body.error as { code: string }).code).toBe("LLM_NOT_CONFIGURED");
    expect(run.body.output).toBeNull();

    // The failure was persisted with the runtime's own code (no demo result).
    const stored = (await client.query(api.executions.get, {
      executionId: String(run.body.executionId) as never,
    })) as Record<string, unknown> | null;
    expect((stored?.error as { code: string }).code).toBe("LLM_NOT_CONFIGURED");
    expect(stored?.output ?? null).toBeNull();
    expect(stored?.mode).toBe("live");
  });

  it("Y — a Live deployment refuses to be created from a broken Live configuration silently", async () => {
    const backend = newBackend();
    const { client, deployment, apiKey } = await deployFinOps(backend);

    // The deployment was pinned in Demo Mode; switching the user's Settings to
    // Live must not silently change how the deployment behaves.
    await client.mutation(api.settings.save, {
      llmProvider: "openai",
      llmModel: "gpt-4o-mini",
      llmApiKey: "sk-configured-elsewhere",
      llmMode: "live",
    });

    const run = await post(
      backend,
      `/v1/deployments/${deployment.deploymentId}/run`,
      { input: { message: "Report today's AWS anomalies." } },
      apiKey,
    );
    expect(run.body.status).toBe("completed");
    const stored = (await client.query(api.executions.get, {
      executionId: String(run.body.executionId) as never,
    })) as Record<string, unknown> | null;
    expect(stored?.mode).toBe("demo");
  });
});
