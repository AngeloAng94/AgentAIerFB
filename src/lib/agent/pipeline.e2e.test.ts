/// <reference types="vite/client" />

/**
 * AgentAIer — release-gate END-TO-END verification.
 *
 * These tests execute the REAL Convex functions (queries, mutations and actions)
 * against an in-process Convex backend provided by `convex-test`. Nothing inside
 * the product code is stubbed: Architect, AgentSpecification, Validation,
 * Compiler, Runtime, Tool Registry, Approvals, Knowledge, Versioning,
 * Evaluations and Persistence all run exactly as they do in the deployment.
 *
 * Live Mode is verified against a local HTTP server that speaks the
 * OpenAI-compatible chat-completions protocol, so real provider requests,
 * real failure codes and knowledge context injection are observed on the wire.
 *
 * Scope: this is not a run against the hosted deployment (no auth session and no
 * network provider key), but every function, table and authorization check is
 * the production code path. Provider calls are made with the product's own
 * `fetch` client against a local endpoint.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { convexTest } from "convex-test";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import schema from "../../convex/schema";
import { api, internal } from "../../convex/_generated/api";
import { formatContext, retrieve } from "./knowledge";

const modules = import.meta.glob("../../convex/**/*.*s");

const ALICE = { subject: "user_alice|session_alice" };
const BOB = { subject: "user_bob|session_bob" };

function newBackend() {
  return convexTest(schema, modules);
}

type Backend = ReturnType<typeof newBackend>;
type Client = ReturnType<Backend["withIdentity"]>;
type Identity = typeof ALICE;

// ── Environment isolation ────────────────────────────────────────────────────
// The LLM provider falls back to env vars when no per-user settings exist.
// Clearing them makes Demo/Live behaviour deterministic in the test process
// (and is what lets us assert "Live Mode without a key fails explicitly").
const LLM_ENV_KEYS = ["LLM_API_KEY", "LLM_API_URL", "LLM_MODEL", "LLM_PROVIDER", "LLM_TIMEOUT_MS"];
const savedEnv: Record<string, string | undefined> = {};

beforeAll(() => {
  for (const key of LLM_ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  // This suite points the HTTP tool at its OWN loopback endpoint (the fake
  // provider doubles as the tool server), so the outbound guard is opened for
  // exactly this file. The SSRF suite proves the deny-by-default behaviour.
  process.env.AGENT_HTTP_ALLOW_PRIVATE = "1";
});

afterAll(() => {
  for (const key of LLM_ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

// ── Reference scenarios (§2 A–E) ─────────────────────────────────────────────
const SCENARIOS = [
  { key: "A", label: "AWS FinOps", prompt: "Crea un agente che monitori i costi AWS e rilevi anomalie.", domain: "FinOps" },
  {
    key: "B",
    label: "IT support",
    prompt: "Crea un agente IT che utilizzi la documentazione aziendale e apra ticket nel CMDB ServiceNow.",
    domain: "IT Service Management",
  },
  {
    key: "C",
    label: "Research",
    prompt: "Crea un agente di ricerca che cerchi informazioni online, confronti le fonti e produca un report.",
    domain: "Research",
  },
  {
    key: "D",
    label: "HR onboarding",
    prompt: "Crea un agente HR che gestisca il processo di onboarding di un nuovo dipendente.",
    domain: "Human Resources",
  },
  {
    key: "E",
    label: "Sales / CRM",
    prompt:
      "Crea un agente commerciale che analizzi una richiesta cliente, recuperi informazioni dal CRM e prepari una risposta.",
    domain: "Sales",
  },
] as const;

const AWS_PROMPT = SCENARIOS[0].prompt;
const HR_PROMPT = SCENARIOS[3].prompt;
const RESEARCH_PROMPT = SCENARIOS[2].prompt;

const KNOWLEDGE_DOC = [
  "Company onboarding policy (internal).",
  "Day one: the new hire completes the badge form at the security desk and receives a laptop from IT.",
  "Remote hires: the QUANTUM-ORCHID onboarding hotline handles every exception for remote hires.",
  "Day five: benefits enrollment must be completed before the payroll cutoff.",
].join("\n\n");

const KNOWLEDGE_QUESTION = "How does the onboarding hotline handle exceptions for remote hires?";

/**
 * Full create path exactly as the product performs it:
 *   prompt → Architect (Intent Analysis) → AgentSpecification → Validation →
 *   Compiler → agents.create (version 1 snapshot).
 */
async function createAgentFromPrompt(
  backend: Backend,
  identity: Identity,
  prompt: string,
  domain: string,
) {
  const client = backend.withIdentity(identity);
  const generated = await client.action(api.architect.generateSpecification, { goal: prompt, domain });
  // The Architect's feasibility gate only refuses capabilities this deployment
  // lacks; every scenario below is an executable request, and that is asserted
  // rather than assumed (a refusal returns no specification at all).
  expect(generated.classification).toBe("EXECUTABLE");
  const spec = generated.specification!;

  const compiled = await client.action(api.architect.validateAndCompile, { specification: spec });

  const agentId = await client.mutation(api.agents.create, {
    name: spec.name,
    description: spec.description,
    goal: spec.goal,
    role: spec.role,
    instructions: spec.instructions,
    domain: spec.metadata.domain ?? domain,
    specification: spec,
    model: spec.model,
    toolIds: spec.tools.map((tool) => tool.toolId),
    knowledge: spec.knowledge.map((k) => ({
      id: k.id,
      name: k.name,
      type: k.type,
      description: k.description,
    })),
    memory: { type: spec.memory.type, description: spec.memory.description },
    workflow: spec.workflow.map((step) => ({
      id: step.id,
      type: step.type,
      name: step.name,
      description: step.description,
      toolId: step.toolId ?? undefined,
    })),
    triggers: spec.triggers.map((trigger) => ({ type: trigger.type, config: trigger.config })),
    output: { format: spec.output.format, description: spec.output.description },
    permissions: {
      mode: spec.permissions.mode,
      requiresApproval: spec.permissions.requiresApproval,
    },
    guardrails: spec.guardrails,
    approvalRules: spec.permissions.requiresApproval,
    status: "draft",
  });

  return { agentId, spec, compiled, mode: generated.mode };
}

// ── Local OpenAI-compatible provider ─────────────────────────────────────────
interface ProviderRequest {
  path: string;
  authorization: string | undefined;
  body: Record<string, unknown>;
}

interface FakeProvider {
  /** Base URL as configured in Settings → AI Configuration */
  baseUrl: string;
  requests: ProviderRequest[];
  close: () => Promise<void>;
}

type ProviderReply = {
  status?: number;
  content?: string;
  /** Raw body override (used for malformed payloads). */
  raw?: string;
  /** Delay before answering (used to force a client timeout). */
  delayMs?: number;
};

/** A minimal OpenAI-compatible server: /v1/chat/completions + a tool echo route. */
async function startProvider(
  reply: (body: Record<string, unknown>, requestIndex: number) => ProviderReply,
): Promise<FakeProvider> {
  const requests: ProviderRequest[] = [];

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => {
      raw += chunk.toString();
    });
    req.on("end", () => {
      const path = String(req.url ?? "");
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      requests.push({ path, authorization: req.headers.authorization, body });

      if (path.includes("/tools/")) {
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: true, tool: "echo", received: body }));
        return;
      }

      const outcome = reply(body, requests.length - 1);
      const send = () => {
        res.statusCode = outcome.status ?? 200;
        res.setHeader("content-type", "application/json");
        res.end(
          outcome.raw ??
            JSON.stringify({
              choices: [
                { index: 0, message: { role: "assistant", content: outcome.content ?? "" } },
              ],
              usage: { prompt_tokens: 42, completion_tokens: 21, total_tokens: 63 },
            }),
        );
      };
      if (outcome.delayMs) setTimeout(send, outcome.delayMs);
      else send();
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

/** A specification JSON as an LLM would return it. */
function liveSpecificationJson(name: string) {
  return JSON.stringify({
    name,
    description: "Live agent created by the release-gate provider",
    goal: "Handle the configured task using the declared tools",
    role: "assistant",
    instructions: "Use the declared tools and produce a concise structured result.",
    tools: [
      { toolId: "web_search", toolName: "Web Search", enabled: true },
      { toolId: "http_api", toolName: "HTTP API", enabled: true },
    ],
    knowledge: [{ id: "kb_1", name: "Company policies", type: "document" }],
    workflow: [
      { id: "step_1", type: "input", name: "Receive request" },
      { id: "step_2", type: "output", name: "Deliver result" },
    ],
    permissions: { mode: "read-create", requiresApproval: [] },
    guardrails: ["Never invent data"],
    triggers: [{ type: "manual" }],
    output: { format: "text" },
  });
}

/** A runtime plan JSON as an LLM would return it. */
function livePlanJson(finalOutput: string, steps: unknown[]) {
  return JSON.stringify({
    reasoning: "Plan derived from the task and the available tools.",
    steps,
    finalOutput,
    usedTools: [],
  });
}

/** Configure Live Mode against the fake provider. */
async function useLiveProvider(client: Client, baseUrl: string, model = "gpt-4o-mini") {
  await client.mutation(api.settings.save, {
    llmProvider: "openai-compatible",
    llmBaseUrl: baseUrl,
    llmModel: model,
    llmApiKey: "sk-test-release-gate",
    llmMode: "live",
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// A. CREATE AGENT — prompt → spec → validation → compiler → version 1
// ─────────────────────────────────────────────────────────────────────────────
describe("E2E A — create agent", () => {
  it("runs the full architect pipeline for all five reference scenarios and snapshots version 1", async () => {
    const backend = newBackend();
    const alice = backend.withIdentity(ALICE);
    const names = new Set<string>();

    for (const scenario of SCENARIOS) {
      const { agentId, spec, compiled, mode } = await createAgentFromPrompt(
        backend,
        ALICE,
        scenario.prompt,
        scenario.domain,
      );

      // Demo Mode is explicit and the generated specification is domain-specific.
      expect(mode).toBe("demo");
      expect(spec.metadata.domain).toBe(scenario.domain);
      expect(compiled.ok).toBe(true);
      expect(compiled.config).not.toBeNull();
      expect(names.has(spec.name)).toBe(false);
      names.add(spec.name);

      const stored = await alice.query(api.agents.get, { agentId });
      expect(stored?.version).toBe(1);
      expect(stored?.userId).toBe("user_alice");

      const versions = await alice.query(api.agents.listVersions, { agentId });
      expect(versions.map((v) => v.version)).toEqual([1]);
      expect(versions[0].note).toBe("Initial version");
    }

    expect(await alice.query(api.agents.list, {})).toHaveLength(SCENARIOS.length);
  });

  it("reports structured validation issues the Studio can render (✓ / ⚠ / ✕)", async () => {
    const backend = newBackend();
    const client = backend.withIdentity(ALICE);

    const { compiled } = await createAgentFromPrompt(backend, ALICE, AWS_PROMPT, "FinOps");

    expect(compiled.validation.valid).toBe(true);
    const codes = compiled.validation.warnings.map((w) => w.code);
    // The demo architect defaults to read-only, so elevated tools are warned about.
    expect(codes).toContain("TOOL_NOT_AUTHORIZED");
    expect(codes).toContain("APPROVAL_REQUIRED");
    expect(client).toBeDefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// B. RUN AGENT — runtime → registry → tool execution → persistence
// ─────────────────────────────────────────────────────────────────────────────
describe("E2E B — run agent", () => {
  it("executes through the registry and persists execution + steps + output", async () => {
    const backend = newBackend();
    const client = backend.withIdentity(ALICE);
    const { agentId } = await createAgentFromPrompt(backend, ALICE, RESEARCH_PROMPT, "Research");

    const result = await client.action(api.runtime.executeAgent, {
      agentId,
      input: "Summarize the latest findings on solid-state battery density.",
    });

    expect(result.status).toBe("completed");
    expect(result.mode).toBe("demo");
    expect(result.usedTools).toContain("web_search");
    expect(result.finalOutput.length).toBeGreaterThan(0);
    expect(result.duration).toBeGreaterThanOrEqual(0);

    // Execution persisted with its trace and token usage.
    const execution = await client.query(api.executions.get, { executionId: result.executionId });
    expect(execution).not.toBeNull();
    expect(execution?.status).toBe("completed");
    expect(execution?.agentVersion).toBe(1);
    expect(execution?.mode).toBe("demo");
    expect(execution?.input).toContain("solid-state");
    expect(execution?.steps.length).toBeGreaterThan(0);
    expect(execution?.steps.map((s) => s.type)).toContain("tool_call");
    expect(execution?.tokenUsage?.total).toBeGreaterThan(0);

    // History is reachable only through the owner.
    const history = await client.query(api.executions.listByAgent, { agentId });
    expect(history).toHaveLength(1);
  });

  it("refuses a tool the agent does not declare (registry-only resolution)", async () => {
    const backend = newBackend();
    const client = backend.withIdentity(ALICE);
    const { agentId, spec } = await createAgentFromPrompt(backend, ALICE, RESEARCH_PROMPT, "Research");

    // Publish a specification without tools (tools + workflow stay consistent,
    // so the run compiles) and let the planner ask for a tool that is gone.
    await client.mutation(api.agents.updateWithVersion, {
      agentId,
      specification: { ...spec, tools: [], workflow: [], version: 2 },
      note: "Remove tools",
    });

    const result = await client.action(api.runtime.executeAgent, {
      agentId,
      input: "Summarize findings without tools.",
    });

    expect(result.usedTools).toEqual([]);
    const execution = await client.query(api.executions.get, { executionId: result.executionId });
    const refusal = execution?.steps.find((s) => String(s.output ?? "").includes("TOOL_NOT_AUTHORIZED"));
    expect(refusal).toBeDefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// C. APPROVAL — waiting_approval → approve → resume → completed (and reject)
// ─────────────────────────────────────────────────────────────────────────────
describe("E2E C — human approval", () => {
  async function prepareAgent(backend: Backend) {
    const client = backend.withIdentity(ALICE);
    const { agentId, spec } = await createAgentFromPrompt(backend, ALICE, AWS_PROMPT, "FinOps");

    // Mirror the Studio: widen the permission mode so the approval-gated tool is
    // authorized, and publish it as version 2.
    await client.mutation(api.agents.updateWithVersion, {
      agentId,
      specification: {
        ...spec,
        permissions: { mode: "read-create", requiresApproval: ["Email Sender"] },
        version: 2,
      },
      note: "Widen permissions for the report email",
    });
    return { client, agentId };
  }

  it("pauses at the gate, resumes on approve and completes with the tool result", async () => {
    const backend = newBackend();
    const { client, agentId } = await prepareAgent(backend);

    const paused = await client.action(api.runtime.executeAgent, {
      agentId,
      input: "Produce today's cost report and email it to the cloud manager.",
    });
    expect(paused.status).toBe("waiting_approval");

    const execution = await client.query(api.executions.get, { executionId: paused.executionId });
    expect(execution?.status).toBe("waiting_approval");
    expect(execution?.agentVersion).toBe(2);
    expect(execution?.pendingApprovalId).toBeDefined();

    const approvals = await client.query(api.approvals.listByExecution, {
      executionId: paused.executionId,
    });
    expect(approvals).toHaveLength(1);
    expect(approvals[0].status).toBe("pending");
    expect(approvals[0].toolName).toBe("Email Sender");

    // Approve → the runtime decides the approval and executes the tool for real.
    const resumed = await client.action(api.runtime.resumeAfterApproval, {
      executionId: paused.executionId,
      approved: true,
    });
    expect(resumed.status).toBe("completed");

    const after = await client.query(api.executions.get, { executionId: paused.executionId });
    expect(after?.status).toBe("completed");
    // The loop CONTINUED after the approved tool: the final answer is the
    // scripted Demo Mode report, which is only produced by the turn AFTER the
    // approved call's observation went back into the conversation.
    expect(String(after?.output)).toContain("AWS Cost Report");
    // ...and the call the human approved executed EXACTLY ONCE on the SAME
    // trace, with its real (Demo Mode mock) result recorded as the observation.
    const approvedCalls = (after?.steps ?? []).filter(
      (s) => s.type === "tool_call" && s.toolCall?.toolId === "email_sender",
    );
    expect(approvedCalls).toHaveLength(1);
    expect(approvedCalls[0].status).toBe("completed");
    expect(String(approvedCalls[0].output ?? "")).toContain("msg_demo_001");
    const approvedObservation = after?.steps.find(
      (s) => s.type === "observation" && String(s.name ?? "").includes("Email Sender"),
    );
    expect(approvedObservation).toBeDefined();

    const decided = await client.query(api.approvals.listByExecution, {
      executionId: paused.executionId,
    });
    expect(decided[0].status).toBe("approved");
    expect(decided[0].decidedAt).toBeGreaterThan(0);

    // The trace shows the gate step as approved and executed, on the same execution.
    const gateStep = after?.steps.find((s) => s.type === "approval");
    expect(gateStep?.approved).toBe(true);
    expect(gateStep?.status).toBe("completed");
    expect(gateStep?.toolCall?.toolId).toBe("email_sender");
  });

  it("terminates safely on reject and records the rejection", async () => {
    const backend = newBackend();
    const { client, agentId } = await prepareAgent(backend);

    const paused = await client.action(api.runtime.executeAgent, {
      agentId,
      input: "Email the daily cost report.",
    });
    expect(paused.status).toBe("waiting_approval");

    const rejected = await client.action(api.runtime.resumeAfterApproval, {
      executionId: paused.executionId,
      approved: false,
    });
    expect(rejected.status).toBe("cancelled");

    const execution = await client.query(api.executions.get, { executionId: paused.executionId });
    expect(execution?.status).toBe("cancelled");
    expect(String(execution?.output)).toContain("rejected");

    const approvals = await client.query(api.approvals.listByExecution, {
      executionId: paused.executionId,
    });
    expect(approvals[0].status).toBe("rejected");

    // Resuming a finished execution is refused explicitly.
    await expect(
      client.action(api.runtime.resumeAfterApproval, {
        executionId: paused.executionId,
        approved: true,
      }),
    ).rejects.toThrow(/not waiting for approval/i);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// D. KNOWLEDGE — upload → extract → chunk → embed → persist → retrieve
// ─────────────────────────────────────────────────────────────────────────────
describe("E2E D — knowledge pipeline", () => {
  it("stores the document, retrieves the relevant chunk and executes the agent", async () => {
    const backend = newBackend();
    const client = backend.withIdentity(ALICE);
    const { agentId } = await createAgentFromPrompt(backend, ALICE, HR_PROMPT, "Human Resources");

    const upload = await client.mutation(api.knowledge.uploadDocument, {
      agentId,
      name: "onboarding-policy.md",
      mimeType: "text/markdown",
      size: KNOWLEDGE_DOC.length,
      text: KNOWLEDGE_DOC,
    });
    expect(upload.status).toBe("ready");

    const availability = await client.query(api.knowledge.availability, { agentId });
    expect(availability.documents).toBe(1);
    expect(availability.retrievable).toBe(1);
    expect(availability.chunks).toBeGreaterThan(0);

    const documents = await client.query(api.knowledge.listDocuments, { agentId });
    expect(documents[0].name).toBe("onboarding-policy.md");
    expect(documents[0].status).toBe("ready");

    // Retrieval over the persisted vectors (the same call the runtime makes).
    const corpus = await client.query(internal.knowledge.getCorpus, { agentId });
    expect(corpus).toHaveLength(1);
    expect(corpus[0].chunks.length).toBeGreaterThan(0);

    const results = retrieve(
      KNOWLEDGE_QUESTION,
      corpus.map((doc) => ({ id: String(doc._id), name: doc.name, chunks: doc.chunks })),
      4,
    );
    expect(results.length).toBeGreaterThan(0);
    expect(formatContext(results)).toContain("QUANTUM-ORCHID");

    // The agent runs with the knowledge source configured and indexed.
    const result = await client.action(api.runtime.executeAgent, {
      agentId,
      input: KNOWLEDGE_QUESTION,
    });
    expect(result.status).toBe("completed");

    // Deleting the document removes its chunks too.
    await client.mutation(api.knowledge.deleteDocument, { documentId: upload.documentId });
    const after = await client.query(api.knowledge.availability, { agentId });
    expect(after.documents).toBe(0);
    expect(after.chunks).toBe(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// E. VERSIONING — executions stay pinned; restore never rewrites history
// ─────────────────────────────────────────────────────────────────────────────
describe("E2E E — versioning", () => {
  it("pins every execution to its agent version and keeps history immutable", async () => {
    const backend = newBackend();
    const client = backend.withIdentity(ALICE);
    const { agentId, spec } = await createAgentFromPrompt(backend, ALICE, RESEARCH_PROMPT, "Research");

    // v1 run
    const first = await client.action(api.runtime.executeAgent, {
      agentId,
      input: "First research question.",
    });
    const firstExecution = await client.query(api.executions.get, { executionId: first.executionId });
    expect(firstExecution?.agentVersion).toBe(1);
    const firstStepsSnapshot = JSON.stringify(firstExecution?.steps);

    // Modify the agent → v2
    await client.mutation(api.agents.updateWithVersion, {
      agentId,
      specification: { ...spec, goal: "Compare sources and flag conflicting estimates.", version: 2 },
      note: "Sharpen the goal",
    });

    const second = await client.action(api.runtime.executeAgent, {
      agentId,
      input: "Second research question.",
    });
    const secondExecution = await client.query(api.executions.get, { executionId: second.executionId });
    expect(secondExecution?.agentVersion).toBe(2);

    // The v1 execution is untouched by the later edit.
    const rereadFirst = await client.query(api.executions.get, { executionId: first.executionId });
    expect(rereadFirst?.agentVersion).toBe(1);
    expect(JSON.stringify(rereadFirst?.steps)).toBe(firstStepsSnapshot);

    // Restore v1 → published as v3 (history is append-only).
    const restoredVersion = await client.mutation(api.agents.restoreVersion, {
      agentId,
      version: 1,
    });
    expect(restoredVersion).toBe(3);

    const versions = await client.query(api.agents.listVersions, { agentId });
    expect(versions.map((v) => v.version).sort()).toEqual([1, 2, 3]);
    expect(versions.find((v) => v.version === 3)?.note).toBe("Restored from v1");

    // Neither execution changed.
    const afterRestore = await client.query(api.executions.get, { executionId: first.executionId });
    expect(JSON.stringify(afterRestore?.steps)).toBe(firstStepsSnapshot);
    expect(afterRestore?.agentVersion).toBe(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// F. ERROR HANDLING — specs, tools, cancel/timeout, Live Mode
// ─────────────────────────────────────────────────────────────────────────────
describe("E2E F — error handling", () => {
  it("returns structured validation errors for broken specifications", async () => {
    const backend = newBackend();
    const client = backend.withIdentity(ALICE);

    // First seed the registry through a normal architect call.
    await client.action(api.architect.generateSpecification, { goal: AWS_PROMPT, domain: "FinOps" });

    const missingFields = await client.action(api.architect.validateAndCompile, {
      specification: {
        name: "",
        goal: "",
        instructions: "",
        tools: [],
        knowledge: [],
        workflow: [],
        permissions: { mode: "read-only", requiresApproval: [] },
        guardrails: [],
        triggers: [],
        model: { provider: "openai", name: "gpt-4o" },
      },
    });
    expect(missingFields.ok).toBe(false);
    expect(missingFields.errors.length).toBeGreaterThan(0);

    const ghostTool = await client.action(api.architect.validateAndCompile, {
      specification: {
        name: "Ghost",
        goal: "Use a tool that does not exist",
        instructions: "Call the ghost tool",
        tools: [{ toolId: "does_not_exist", toolName: "Ghost Tool", enabled: true }],
        knowledge: [],
        workflow: [],
        permissions: { mode: "full-access", requiresApproval: [] },
        guardrails: [],
        triggers: [],
        model: { provider: "openai", name: "gpt-4o" },
      },
    });
    expect(ghostTool.ok).toBe(false);
    expect(ghostTool.validation.errors.some((e) => e.code === "TOOL_NOT_FOUND")).toBe(true);
  });

  it("fails explicitly when the agent configuration cannot compile", async () => {
    const backend = newBackend();
    const client = backend.withIdentity(ALICE);
    const { agentId, spec } = await createAgentFromPrompt(backend, ALICE, RESEARCH_PROMPT, "Research");

    // Publish a specification with no goal → the runtime cannot compile it.
    await client.mutation(api.agents.updateWithVersion, {
      agentId,
      specification: { ...spec, goal: "", instructions: "", version: 2 },
      note: "Break the spec on purpose",
    });

    await expect(
      client.action(api.runtime.executeAgent, { agentId, input: "Should not run." }),
    ).rejects.toThrow(/SPEC_INVALID/);

    // The failed attempt is persisted with its error code (never a fake result).
    const executions = await client.query(api.executions.listByUser, {});
    expect(executions[0].status).toBe("failed");
    expect(executions[0].error?.code).toBe("SPEC_INVALID");
  });

  it("cancels a waiting execution and refuses to cancel a finished one", async () => {
    const backend = newBackend();
    const client = backend.withIdentity(ALICE);
    const { agentId, spec } = await createAgentFromPrompt(backend, ALICE, AWS_PROMPT, "FinOps");
    await client.mutation(api.agents.updateWithVersion, {
      agentId,
      specification: {
        ...spec,
        permissions: { mode: "read-create", requiresApproval: ["Email Sender"] },
        version: 2,
      },
    });

    const paused = await client.action(api.runtime.executeAgent, {
      agentId,
      input: "Send the cost report.",
    });
    expect(paused.status).toBe("waiting_approval");

    const cancelled = await client.action(api.runtime.cancelExecution, {
      executionId: paused.executionId,
    });
    expect(cancelled.status).toBe("cancelled");

    const execution = await client.query(api.executions.get, { executionId: paused.executionId });
    expect(execution?.status).toBe("cancelled");
    expect(String(execution?.output)).toContain("EXECUTION_CANCELLED");

    await expect(
      client.action(api.runtime.cancelExecution, { executionId: paused.executionId }),
    ).rejects.toThrow(/already finished/i);
  });

  it("requires an input for an execution", async () => {
    const backend = newBackend();
    const client = backend.withIdentity(ALICE);
    const { agentId } = await createAgentFromPrompt(backend, ALICE, RESEARCH_PROMPT, "Research");

    await expect(
      client.action(api.runtime.executeAgent, { agentId, input: "   " }),
    ).rejects.toThrow(/INPUT_REQUIRED/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// DEMO vs LIVE — the provider is the only LLM used in Live Mode
// ─────────────────────────────────────────────────────────────────────────────
describe("DEMO vs LIVE", () => {
  it("fails explicitly in Live Mode without a key and never falls back to Demo", async () => {
    const backend = newBackend();
    const client = backend.withIdentity(ALICE);
    const { agentId } = await createAgentFromPrompt(backend, ALICE, RESEARCH_PROMPT, "Research");

    // Switch to Live Mode without configuring a key.
    await client.mutation(api.settings.save, { llmProvider: "openai", llmMode: "live" });

    await expect(
      client.action(api.runtime.executeAgent, { agentId, input: "Run something." }),
    ).rejects.toThrow(/LLM_NOT_CONFIGURED/);

    await expect(
      client.action(api.architect.generateSpecification, { goal: "Any goal", domain: "General" }),
    ).rejects.toThrow(/LLM_NOT_CONFIGURED/);

    // No execution was created for the failed Live attempt (nothing ran at all).
    expect(await client.query(api.executions.listByUser, {})).toHaveLength(0);

    // The public settings view never leaks the key, only whether one exists.
    const settings = await client.query(api.settings.get, {});
    expect(settings?.llmMode).toBe("live");
    expect(settings?.hasApiKey).toBe(false);
    expect(JSON.stringify(settings)).not.toContain("llmApiKey");
  });

  it("uses ONLY the configured provider and injects retrieved knowledge into the request", async () => {
    let runtimeTurns = 0;
    const provider = await startProvider((body) => {
      const messages = (body.messages ?? []) as Array<{ role: string; content: string }>;
      const system = messages.find((m) => m.role === "system")?.content ?? "";
      // The runtime asks for a plan; the architect asks for a specification.
      if (system.includes("AGENT RUNTIME") || system.includes("AGENT NAME")) {
        runtimeTurns += 1;
        // Turn 1 requests the real tool and also carries a finalOutput: the
        // runtime must IGNORE that answer and take another turn. Turn 2 is only
        // reachable with the observation in the conversation and answers from it.
        if (runtimeTurns === 1) {
          return {
            content: livePlanJson("(ignored: the tool must run first)", [
              {
                type: "tool_call",
                name: "Echo the tool payload",
                toolId: "http_api",
                toolInput: { method: "GET", url: `${providerUrl}/tools/echo` },
                requiresApproval: false,
              },
              { type: "output", name: "Deliver result" },
            ]),
          };
        }
        return {
          content: livePlanJson("LIVE-RESULT: remote hires use the QUANTUM-ORCHID hotline.", [
            { type: "output", name: "Deliver result" },
          ]),
        };
      }
      return { content: liveSpecificationJson("Live Onboarding Assistant") };
    });

    // `providerUrl` is resolved after the server starts (see below).
    let providerUrl = provider.baseUrl;

    try {
      const backend = newBackend();
      const client = backend.withIdentity(ALICE);
      providerUrl = provider.baseUrl;

      // Knowledge first, still in Demo Mode.
      const { agentId, spec } = await createAgentFromPrompt(backend, ALICE, HR_PROMPT, "Human Resources");
      await client.mutation(api.knowledge.uploadDocument, {
        agentId,
        name: "onboarding-policy.md",
        mimeType: "text/markdown",
        size: KNOWLEDGE_DOC.length,
        text: KNOWLEDGE_DOC,
      });

      // Widen permissions so the HTTP tool is authorized (Studio path).
      await client.mutation(api.agents.updateWithVersion, {
        agentId,
        specification: { ...spec, permissions: { mode: "read-modify", requiresApproval: [] }, version: 2 },
      });

      await useLiveProvider(client, provider.baseUrl);

      // ── Architect: real request to the configured provider ──
      const generated = await client.action(api.architect.generateSpecification, {
        goal: "Draft the onboarding plan for a remote hire.",
        domain: "Human Resources",
      });
      expect(generated.mode).toBe("live");
      expect(generated.classification).toBe("EXECUTABLE");
      expect(generated.specification?.name).toBe("Live Onboarding Assistant");

      const architectRequest = provider.requests[0];
      expect(architectRequest.path).toBe("/v1/chat/completions");
      expect(architectRequest.authorization).toBe("Bearer sk-test-release-gate");
      expect(architectRequest.body.model).toBe("gpt-4o-mini");
      expect(JSON.stringify(architectRequest.body)).toContain("AgentSpecification");

      // ── Runtime: real request + real tool execution + knowledge injection ──
      const result = await client.action(api.runtime.executeAgent, {
        agentId,
        input: KNOWLEDGE_QUESTION,
      });
      expect(result.mode).toBe("live");
      expect(result.status).toBe("completed");
      expect(result.finalOutput).toContain("LIVE-RESULT");

      const runtimeRequest = provider.requests.find((r) => {
        const messages = (r.body.messages ?? []) as Array<{ role: string; content: string }>;
        return (messages.find((m) => m.role === "system")?.content ?? "").includes("AGENT NAME");
      });
      expect(runtimeRequest).toBeDefined();

      // Knowledge retrieval reached the prompt sent to the provider.
      const systemPrompt = (
        (runtimeRequest?.body.messages ?? []) as Array<{ role: string; content: string }>
      ).find((m) => m.role === "system")?.content;
      expect(systemPrompt).toContain("RETRIEVED KNOWLEDGE CONTEXT");
      expect(systemPrompt).toContain("QUANTUM-ORCHID");

      // Token usage is aggregated from BOTH provider responses (each reports
      // 63 tokens: one for the tool turn, one for the answering turn).
      const execution = await client.query(api.executions.get, { executionId: result.executionId });
      expect(execution?.tokenUsage?.total).toBe(126);
      expect(execution?.mode).toBe("live");

      // The declared tool really executed against the configured endpoint.
      expect(provider.requests.some((r) => r.path.includes("/tools/echo"))).toBe(true);
      const toolStep = execution?.steps.find((s) => s.type === "tool_call");
      expect(JSON.stringify(toolStep?.output)).toContain("echo");
    } finally {
      await provider.close();
    }
  });

  it.each([
    { label: "invalid key (401)", status: 401, code: "LLM_AUTH" },
    { label: "provider error (500)", status: 500, code: "LLM_SERVER_ERROR" },
    { label: "empty completion", status: 200, code: "LLM_BAD_RESPONSE" },
  ])("surfaces $label as $code and never fabricates a demo result", async ({ status, code }) => {
    const provider = await startProvider(() =>
      status === 200 ? { status, content: "" } : { status, raw: JSON.stringify({ error: "boom" }) },
    );

    try {
      const backend = newBackend();
      const client = backend.withIdentity(ALICE);
      const { agentId } = await createAgentFromPrompt(backend, ALICE, RESEARCH_PROMPT, "Research");
      await useLiveProvider(client, provider.baseUrl);

      await expect(
        client.action(api.runtime.executeAgent, { agentId, input: "Do the thing." }),
      ).rejects.toThrow(new RegExp(code));

      const execution = (await client.query(api.executions.listByUser, {}))[0];
      expect(execution.status).toBe("failed");
      expect(execution.error?.code).toBe(code);
      expect(execution.mode).toBe("live");
      expect(String(execution.output ?? "")).not.toContain("Demo Mode");
    } finally {
      await provider.close();
    }
  });

  it("times out on a slow provider instead of silently falling back", async () => {
    const provider = await startProvider(() => ({ delayMs: 2_000, content: "too late" }));
    const previousTimeout = process.env.LLM_TIMEOUT_MS;
    process.env.LLM_TIMEOUT_MS = "200";

    try {
      const backend = newBackend();
      const client = backend.withIdentity(ALICE);
      const { agentId } = await createAgentFromPrompt(backend, ALICE, RESEARCH_PROMPT, "Research");
      await useLiveProvider(client, provider.baseUrl);

      await expect(
        client.action(api.runtime.executeAgent, { agentId, input: "Do the thing." }),
      ).rejects.toThrow(/LLM_TIMEOUT/);

      const execution = (await client.query(api.executions.listByUser, {}))[0];
      expect(execution.status).toBe("failed");
      expect(execution.error?.code).toBe("LLM_TIMEOUT");
    } finally {
      if (previousTimeout === undefined) delete process.env.LLM_TIMEOUT_MS;
      else process.env.LLM_TIMEOUT_MS = previousTimeout;
      await provider.close();
    }
  });

  it("reports an unreachable provider as LLM_NETWORK", async () => {
    const provider = await startProvider(() => ({ content: "unused" }));
    const baseUrl = provider.baseUrl;
    await provider.close(); // nothing is listening on that port any more

    const backend = newBackend();
    const client = backend.withIdentity(ALICE);
    const { agentId } = await createAgentFromPrompt(backend, ALICE, RESEARCH_PROMPT, "Research");
    await useLiveProvider(client, baseUrl);

    await expect(
      client.action(api.runtime.executeAgent, { agentId, input: "Do the thing." }),
    ).rejects.toThrow(/LLM_NETWORK/);

    const execution = (await client.query(api.executions.listByUser, {}))[0];
    expect(execution.status).toBe("failed");
    expect(execution.error?.code).toBe("LLM_NETWORK");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// CROSS-USER ISOLATION — User B vs User A (direct IDs, no client hints)
// ─────────────────────────────────────────────────────────────────────────────
describe("cross-user isolation", () => {
  async function aliceResources(backend: Backend) {
    const alice = backend.withIdentity(ALICE);
    const { agentId } = await createAgentFromPrompt(backend, ALICE, AWS_PROMPT, "FinOps");

    const execution = await alice.action(api.runtime.executeAgent, {
      agentId,
      input: "Check this month's spend.",
    });

    const upload = await alice.mutation(api.knowledge.uploadDocument, {
      agentId,
      name: "policy.md",
      mimeType: "text/markdown",
      size: KNOWLEDGE_DOC.length,
      text: KNOWLEDGE_DOC,
    });

    const evaluationId = await alice.mutation(api.evaluations.create, {
      agentId,
      name: "Reports anomalies",
      input: "Check spend",
      expectedBehavior: "anomaly",
    });

    const approvalId = await alice.mutation(api.approvals.create, {
      executionId: execution.executionId,
      stepOrder: 99,
      toolName: "Email Sender",
      reason: "Cross-user probe",
    });

    return {
      alice,
      agentId,
      executionId: execution.executionId,
      documentId: upload.documentId,
      evaluationId,
      approvalId,
      stepId: (await alice.query(api.executions.get, { executionId: execution.executionId }))!.steps[0]
        ._id,
    };
  }

  it("denies every read of another user's resources (no existence leak)", async () => {
    const backend = newBackend();
    const { agentId, executionId, evaluationId } = await aliceResources(backend);
    const bob = backend.withIdentity(BOB);

    // Reads answer exactly like a missing resource.
    expect(await bob.query(api.agents.get, { agentId })).toBeNull();
    expect(await bob.query(api.executions.get, { executionId })).toBeNull();
    expect(await bob.query(api.evaluations.getOne, { evaluationId })).toBeNull();
    expect(await bob.query(api.agents.list, {})).toHaveLength(0);
    expect(await bob.query(api.executions.listByUser, {})).toHaveLength(0);

    // List endpoints scoped to A's resources are refused.
    await expect(bob.query(api.executions.listByAgent, { agentId })).rejects.toThrow(/NOT_FOUND/);
    await expect(bob.query(api.agents.listVersions, { agentId })).rejects.toThrow(/NOT_FOUND/);
    await expect(bob.query(api.knowledge.listDocuments, { agentId })).rejects.toThrow(/NOT_FOUND/);
    await expect(bob.query(api.knowledge.availability, { agentId })).rejects.toThrow(/NOT_FOUND/);
    await expect(bob.query(api.approvals.listByExecution, { executionId })).rejects.toThrow(/NOT_FOUND/);
    await expect(bob.query(api.evaluations.listByAgent, { agentId })).rejects.toThrow(/NOT_FOUND/);
  });

  it("denies every write, delete and decision on another user's resources", async () => {
    const backend = newBackend();
    const { alice, agentId, executionId, documentId, evaluationId, approvalId } =
      await aliceResources(backend);
    const bob = backend.withIdentity(BOB);

    await expect(bob.mutation(api.agents.update, { agentId, name: "Hijacked" })).rejects.toThrow(
      /NOT_FOUND/,
    );
    await expect(
      bob.mutation(api.agents.updateWithVersion, { agentId, specification: { name: "Hijacked" } }),
    ).rejects.toThrow(/NOT_FOUND/);
    await expect(bob.mutation(api.agents.restoreVersion, { agentId, version: 1 })).rejects.toThrow(
      /NOT_FOUND/,
    );
    await expect(bob.mutation(api.agents.remove, { agentId })).rejects.toThrow(/NOT_FOUND/);

    // ── Authoritative execution writes are INTERNAL ONLY (audit §12A) ──
    // The client API exposes no way to create, complete or append to an
    // execution, so nobody can forge an output, a status or a step trace —
    // not even their own. The write path still re-checks ownership per row.
    // The authoritative write mutations are NOT part of the generated public
    // API any more (the compiled types prove it), so a client reference to them
    // resolves to no server function at all — nothing can be forged.
    // `anyApi` references resolve lazily, so the call is made through an
    // untyped invoker: what matters is that the SERVER has no such export.
    const rawMutation = bob.mutation as unknown as (
      ref: unknown,
      args: unknown,
    ) => Promise<unknown>;
    const removedExecutionsApi = api.executions as unknown as Record<string, unknown>;
    for (const name of [
      "create",
      "complete",
      "addStep",
      "patchStep",
      "savePendingState",
      "claimResume",
    ]) {
      await expect(rawMutation(removedExecutionsApi[name], { executionId })).rejects.toThrow(
        /no such export|Could not find|not found/i,
      );
    }

    // The write path itself is unchanged: reached server-side it still refuses
    // another user's rows (no existence leak, no forged status/output/step).
    await expect(
      bob.mutation(internal.enginePersistence.createExecution, {
        userId: "user_bob_unauthorized",
        agentId,
        agentVersion: 1,
        input: "x",
        mode: "demo",
      }),
    ).rejects.toThrow(/NOT_FOUND/);
    await expect(
      bob.mutation(internal.enginePersistence.completeExecution, {
        userId: "user_bob_unauthorized",
        executionId,
        status: "completed",
        output: "forged",
      }),
    ).rejects.toThrow(/NOT_FOUND/);
    await expect(
      bob.mutation(internal.enginePersistence.addStep, {
        userId: "user_bob_unauthorized",
        executionId,
        order: 50,
        type: "output",
        name: "injected",
        status: "completed",
        requiresApproval: false,
      }),
    ).rejects.toThrow(/NOT_FOUND/);

    await expect(bob.mutation(api.approvals.decide, { approvalId, approved: true })).rejects.toThrow(
      /NOT_FOUND/,
    );
    await expect(
      bob.mutation(api.approvals.create, { executionId, stepOrder: 1, toolName: "X", reason: "y" }),
    ).rejects.toThrow(/NOT_FOUND/);

    await expect(bob.mutation(api.knowledge.deleteDocument, { documentId })).rejects.toThrow(
      /NOT_FOUND/,
    );
    await expect(
      bob.mutation(api.knowledge.uploadDocument, {
        agentId,
        name: "sneaky.md",
        mimeType: "text/plain",
        size: 4,
        text: "data",
      }),
    ).rejects.toThrow(/NOT_FOUND/);

    await expect(bob.mutation(api.evaluations.remove, { evaluationId })).rejects.toThrow(/NOT_FOUND/);
    // An evaluation result is authoritative: `recordResult` is internal only (it
    // is absent from the generated public API), so a client cannot forge a pass;
    // the server-side write still refuses B's row.
    await expect(
      rawMutation((api.evaluations as unknown as Record<string, unknown>).recordResult, {
        evaluationId,
        passed: true,
        actual: "fake",
      }),
    ).rejects.toThrow(/no such export|Could not find|not found/i);
    await expect(
      bob.mutation(internal.evaluations.recordResult, {
        evaluationId,
        passed: true,
        actual: "fake",
      }),
    ).rejects.toThrow(/NOT_FOUND/);
    await expect(bob.action(api.evaluations.run, { evaluationId })).rejects.toThrow(/not found/i);

    // Actions on A's agent/execution are refused as well.
    await expect(bob.action(api.runtime.executeAgent, { agentId, input: "x" })).rejects.toThrow(
      /NOT_FOUND/,
    );
    await expect(
      bob.action(api.runtime.resumeAfterApproval, { executionId, approved: true }),
    ).rejects.toThrow(/NOT_FOUND/);
    await expect(bob.action(api.runtime.cancelExecution, { executionId })).rejects.toThrow(
      /NOT_FOUND/,
    );

    // A's resources are intact and still served to A.
    const stored = await alice.query(api.agents.get, { agentId });
    expect(stored?.name).not.toBe("Hijacked");
    const approvals = await alice.query(api.approvals.listByExecution, { executionId });
    expect(approvals.find((a) => a._id === approvalId)?.status).toBe("pending");
    const evaluations = await alice.query(api.evaluations.listByAgent, { agentId });
    expect(evaluations).toHaveLength(1);
    expect(await alice.query(api.knowledge.availability, { agentId })).toMatchObject({
      documents: 1,
      retrievable: 1,
    });
  });

  it("denies anonymous callers everywhere", async () => {
    const backend = newBackend();
    const { agentId, executionId, documentId, evaluationId } = await aliceResources(backend);
    const anonymous = backend; // no identity attached

    await expect(anonymous.query(api.agents.list, {})).rejects.toThrow(/AUTH_REQUIRED/);
    await expect(anonymous.query(api.agents.get, { agentId })).resolves.toBeNull();
    await expect(anonymous.query(api.executions.get, { executionId })).resolves.toBeNull();
    await expect(anonymous.query(api.agents.listVersions, { agentId })).rejects.toThrow(
      /AUTH_REQUIRED/,
    );
    await expect(anonymous.mutation(api.knowledge.deleteDocument, { documentId })).rejects.toThrow(
      /AUTH_REQUIRED/,
    );
    await expect(anonymous.mutation(api.evaluations.remove, { evaluationId })).rejects.toThrow(
      /AUTH_REQUIRED/,
    );
    await expect(anonymous.action(api.runtime.executeAgent, { agentId, input: "x" })).rejects.toThrow(
      /AUTH_REQUIRED/,
    );
    await expect(anonymous.action(api.architect.generateSpecification, { goal: "x", domain: "y" })).rejects.toThrow(
      /AUTH_REQUIRED/,
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// EVALUATION — deterministic / rule-based
// ─────────────────────────────────────────────────────────────────────────────
describe("E2E — evaluations (deterministic)", () => {
  it("runs a case through the runtime and records pass/fail without LLM judging", async () => {
    const backend = newBackend();
    const client = backend.withIdentity(ALICE);
    const { agentId } = await createAgentFromPrompt(backend, ALICE, RESEARCH_PROMPT, "Research");

    const passId = await client.mutation(api.evaluations.create, {
      agentId,
      name: "Mentions sources",
      input: "Research battery density.",
      expectedBehavior: "sources",
    });
    const failId = await client.mutation(api.evaluations.create, {
      agentId,
      name: "Impossible expectation",
      input: "Research battery density.",
      expectedBehavior: "definitely-not-in-the-output-xyz",
    });

    const pass = await client.action(api.evaluations.run, { evaluationId: passId });
    expect(pass.passed).toBe(true);

    const fail = await client.action(api.evaluations.run, { evaluationId: failId });
    expect(fail.passed).toBe(false);

    const cases = await client.query(api.evaluations.listByAgent, { agentId });
    expect(cases.find((c) => c._id === passId)?.status).toBe("pass");
    expect(cases.find((c) => c._id === failId)?.status).toBe("fail");
    expect(cases.find((c) => c._id === passId)?.lastResult?.actual.length).toBeGreaterThan(0);
  });
});
