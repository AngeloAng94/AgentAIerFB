// ── AgentAIer: built-in tool registry reconciliation (regression) ────────────
//
// The Architect capability gate is CORRECT: it derives capabilities from the
// tool registry only. What used to be wrong is that `seedTools` seeded once and
// never reconciled, so a deployment seeded by an older release kept built-in
// rows without `executor`/`executable` — and the gate then refused a capability
// the product really has ("Missing capability: http_api" for the predefined
// examples).
//
// These tests pin the reconciliation itself (A–E), the predefined examples on a
// fresh AND on a legacy registry (F), and that the gate still refuses what it
// must refuse (G). Everything runs against the real Convex functions.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { api, internal } from "../../convex/_generated/api";
import { builtinRegistryEntries } from "../../convex/seed";
import { ALICE, clearLlmEnv, createAgent, drainScheduled, newBackend, type Backend } from "./harness";
import {
  CAPABILITY_PRESENT_BUT_UNAVAILABLE,
  analyzeFeasibility,
  capabilitySnapshotFromTools,
  type ToolDescriptor,
} from "./feasibility";

type AnyRow = Record<string, unknown>;

async function toolRows(backend: Backend): Promise<AnyRow[]> {
  return (await backend.run(async (ctx) => ctx.db.query("tools").collect())) as AnyRow[];
}

function rowFor(rows: AnyRow[], name: string): AnyRow {
  const row = rows.find((candidate) => candidate.name === name);
  if (!row) throw new Error(`No tool row named "${name}"`);
  return row;
}

/** A row as an older release wrote it: right name, no executor/executable. */
function legacyBuiltin(name: string, description: string, category: string): AnyRow {
  return {
    name,
    description,
    category,
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "object", properties: {} },
    permissions: ["read-only"],
    riskLevel: "read",
    requiresApproval: false,
    enabled: true,
    isBuiltin: true,
  };
}

/**
 * The "OR START WITH AN EXAMPLE" prompts, read from the UI translation source so
 * the test tracks the product instead of a copy that can drift.
 */
function examplePrompts(): string[] {
  const source = readFileSync(new URL("../../lib/i18n.tsx", import.meta.url), "utf8");
  const start = source.indexOf("  en: {");
  const end = source.indexOf("  it: {");
  if (start < 0 || end < 0) {
    throw new Error("Could not locate the English translation block in src/lib/i18n.tsx");
  }
  const english = source.slice(start, end);
  const found = new Map<number, string>();
  for (const match of english.matchAll(/\bex(\d)prompt: "((?:[^"\\]|\\.)*)",/g)) {
    found.set(Number(match[1]), match[2].replace(/\\"/g, '"'));
  }
  return [1, 2, 3, 4, 5, 6, 7, 8].map((index) => {
    const prompt = found.get(index);
    if (!prompt) throw new Error(`Example prompt ex${index} is missing from src/lib/i18n.tsx`);
    return prompt;
  });
}

/**
 * Examples that are EXPECTED to be refused, with the reason. Empty on purpose:
 * every predefined example needs only capabilities this product really has
 * (HTTP API, web search, scheduler), so a refusal means the registry is stale or
 * the gate regressed. Adding an example that needs a missing capability belongs
 * here, with its classification.
 */
const INTENTIONALLY_REFUSED_EXAMPLES: Record<string, string> = {};

describe("BUG 1 — built-in tool registry reconciliation", () => {
  it("TEST A — a fresh deployment receives the canonical built-ins with real executors", async () => {
    const backend = newBackend();
    const alice = backend.withIdentity(ALICE);

    const result = await alice.mutation(api.seed.seedTools, {});
    expect(result.seeded).toBe(true);
    expect(result.created).toBe(builtinRegistryEntries().length);

    const rows = await toolRows(backend);
    expect(rowFor(rows, "HTTP API")).toMatchObject({ executor: "http", executable: true, enabled: true });
    expect(rowFor(rows, "Web Search")).toMatchObject({
      executor: "web_search",
      executable: true,
      enabled: true,
    });
    expect(rowFor(rows, "Scheduler")).toMatchObject({
      executor: "scheduler",
      executable: true,
      enabled: true,
    });

    // …and the capability snapshot the Architect derives sees all three.
    const capabilities = capabilitySnapshotFromTools(rows as unknown as ToolDescriptor[]);
    expect(capabilities.httpApi).toBe(true);
    expect(capabilities.webResearch).toBe(true);
    expect(capabilities.scheduler).toBe(true);
    // Email delivery exists in the registry but still needs a notification
    // provider, so it is reported as present-but-not-executable — never absent.
    expect(capabilities.unavailable).toEqual(["notification"]);
  });

  it("TEST B — a legacy registry is reconciled by the next relevant request (no manual migration)", async () => {
    const backend = newBackend();
    const alice = backend.withIdentity(ALICE);
    const restore = clearLlmEnv();
    try {
      const researchSidekick =
        "Create a research agent that gathers information from the web on a given topic, " +
        "synthesizes findings into a structured report, and cites all sources.";

      // A deployment seeded by an older release: the three outbound built-ins
      // exist, but only as definitions without an executor.
      await backend.run(async (ctx) => {
        await ctx.db.insert(
          "tools",
          legacyBuiltin("Web Search", "Legacy web search definition.", "Web") as never,
        );
        await ctx.db.insert(
          "tools",
          legacyBuiltin("HTTP API", "Legacy HTTP definition.", "API") as never,
        );
      });

      // BEFORE reconciliation the gate is right to refuse — and it must say WHY
      // honestly: the capability exists in the registry, it is just not
      // executable. Never "this deployment has no outbound tool".
      const legacyRows = await toolRows(backend);
      const legacyCapabilities = capabilitySnapshotFromTools(
        legacyRows as unknown as ToolDescriptor[],
      );
      expect(legacyCapabilities.httpApi).toBe(false);
      expect(legacyCapabilities.webResearch).toBe(false);
      expect(legacyCapabilities.unavailable).toEqual(
        expect.arrayContaining(["http_api", "web_research"]),
      );
      const legacyDecision = analyzeFeasibility(researchSidekick, legacyCapabilities);
      expect(legacyDecision.classification).toBe("REQUIRES_CAPABILITY");
      expect(legacyDecision.reason).toBe(CAPABILITY_PRESENT_BUT_UNAVAILABLE);
      expect(legacyDecision.reason).toMatch(/registry/i);
      expect(legacyDecision.reason).not.toMatch(/no outbound tool/i);

      // The next Architect request reconciles the registry itself.
      const analysis = await alice.action(api.architect.analyzeIntent, {
        prompt: researchSidekick,
      });
      expect(analysis.classification).not.toBe("REQUIRES_CAPABILITY");
      expect(analysis.classification).toBe("EXECUTABLE");
      expect(analysis.feasibility.executable).toBe(true);

      // …and the example really progresses to AgentSpecification generation.
      const generated = await alice.action(api.architect.generateSpecification, {
        goal: "Research a topic on the web and produce a structured report",
        domain: "Research",
        request: researchSidekick,
      });
      expect(generated.classification).toBe("EXECUTABLE");
      expect(generated.specification).not.toBeNull();

      // Canonical definitions are restored, and enabled is untouched.
      const rows = await toolRows(backend);
      expect(rowFor(rows, "HTTP API")).toMatchObject({
        executor: "http",
        executable: true,
        enabled: true,
      });
      expect(rowFor(rows, "Web Search")).toMatchObject({
        executor: "web_search",
        executable: true,
        enabled: true,
      });
      // Scheduler was absent entirely: reconciliation created the canonical row.
      expect(rowFor(rows, "Scheduler")).toMatchObject({
        executor: "scheduler",
        executable: true,
      });
      // Stale descriptions are canonical again too.
      expect(String(rowFor(rows, "Web Search").description)).not.toMatch(/legacy/i);
    } finally {
      restore();
    }
  });

  it("TEST C — reconciliation never silently re-enables a disabled built-in tool", async () => {
    const backend = newBackend();
    const alice = backend.withIdentity(ALICE);
    const restore = clearLlmEnv();
    try {
      // An administrator disabled both outbound channels on purpose.
      await backend.run(async (ctx) => {
        await ctx.db.insert(
          "tools",
          { ...legacyBuiltin("Web Search", "Disabled on purpose.", "Web"), enabled: false } as never,
        );
        await ctx.db.insert(
          "tools",
          { ...legacyBuiltin("HTTP API", "Disabled on purpose.", "API"), enabled: false } as never,
        );
      });

      const result = await alice.mutation(api.seed.seedTools, {});
      expect(result.updated + result.unchanged).toBeGreaterThan(0);

      const rows = await toolRows(backend);
      expect(rowFor(rows, "Web Search")).toMatchObject({
        enabled: false,
        executor: "web_search",
        executable: true,
      });
      expect(rowFor(rows, "HTTP API")).toMatchObject({
        enabled: false,
        executor: "http",
        executable: true,
      });

      // The gate must NOT treat a disabled row as an available capability, and
      // the refusal must still explain that the tool exists but is not usable.
      const capabilities = capabilitySnapshotFromTools(rows as unknown as ToolDescriptor[]);
      expect(capabilities.httpApi).toBe(false);
      expect(capabilities.webResearch).toBe(false);
      const decision = analyzeFeasibility(
        "Create a research agent that gathers information from the web and writes a report.",
        capabilities,
      );
      expect(decision.classification).toBe("REQUIRES_CAPABILITY");
      expect(decision.reason).toBe(CAPABILITY_PRESENT_BUT_UNAVAILABLE);
    } finally {
      restore();
    }
  });

  it("TEST D — custom/non-builtin tools are never touched", async () => {
    const backend = newBackend();
    const alice = backend.withIdentity(ALICE);

    await backend.run(async (ctx) => {
      await ctx.db.insert("tools", {
        name: "HTTP API",
        description: "A custom tool that happens to share a built-in name.",
        category: "Internal",
        inputSchema: { type: "object", properties: { note: { type: "string" } } },
        outputSchema: { type: "object", properties: {} },
        permissions: ["read-modify"],
        riskLevel: "high",
        requiresApproval: true,
        enabled: false,
        isBuiltin: false,
        executor: "internal-thing",
        executable: false,
        mockResponse: { note: "custom" },
      } as never);
    });

    await alice.mutation(api.seed.seedTools, {});

    const rows = await toolRows(backend);
    const custom = rows.filter((row) => row.isBuiltin === false);
    expect(custom).toHaveLength(1);
    expect(custom[0]).toMatchObject({
      name: "HTTP API",
      description: "A custom tool that happens to share a built-in name.",
      category: "Internal",
      permissions: ["read-modify"],
      riskLevel: "high",
      requiresApproval: true,
      enabled: false,
      executor: "internal-thing",
      executable: false,
      mockResponse: { note: "custom" },
    });
    // The canonical built-ins were still created alongside it.
    const builtinCount = rows.filter((row) => row.isBuiltin === true).length;
    expect(builtinCount).toBe(builtinRegistryEntries().length);
  });

  it("TEST E — reconciliation is idempotent and writes nothing when nothing changed", async () => {
    const backend = newBackend();
    const alice = backend.withIdentity(ALICE);

    const first = await alice.mutation(api.seed.seedTools, {});
    expect(first.created).toBe(builtinRegistryEntries().length);
    expect(first.updated).toBe(0);

    const second = await alice.mutation(api.seed.seedTools, {});
    expect(second.created).toBe(0);
    expect(second.updated).toBe(0);
    expect(second.unchanged).toBe(builtinRegistryEntries().length);
    expect(second.seeded).toBe(false);

    const third = await alice.mutation(api.seed.seedTools, {});
    expect(third).toMatchObject({ created: 0, updated: 0, unchanged: builtinRegistryEntries().length });

    // No duplicates, ever.
    const rows = await toolRows(backend);
    const names = rows.map((row) => String(row.name));
    expect(new Set(names).size).toBe(names.length);
    expect(rows).toHaveLength(builtinRegistryEntries().length);
  });

  it("TEST F — every predefined example passes feasibility on a fresh AND a legacy registry", async () => {
    const prompts = examplePrompts();
    expect(prompts).toHaveLength(8);
    const restore = clearLlmEnv();
    try {
      for (const prompt of prompts) {
        if (INTENTIONALLY_REFUSED_EXAMPLES[prompt]) continue;

        // (1) Fresh deployment: canonical rows are created by the action itself.
        const fresh = newBackend();
        const freshResult = await fresh
          .withIdentity(ALICE)
          .action(api.architect.analyzeIntent, { prompt });
        expect(freshResult.classification, `fresh: ${prompt}`).toBe("EXECUTABLE");
        expect(freshResult.feasibility.executable, `fresh: ${prompt}`).toBe(true);

        // (2) Legacy deployment: same prompt, stale built-in rows.
        const legacy = newBackend();
        await legacy.run(async (ctx) => {
          await ctx.db.insert(
            "tools",
            legacyBuiltin("Web Search", "Legacy web search definition.", "Web") as never,
          );
          await ctx.db.insert(
            "tools",
            legacyBuiltin("HTTP API", "Legacy HTTP definition.", "API") as never,
          );
          await ctx.db.insert(
            "tools",
            legacyBuiltin("Scheduler", "Legacy scheduler definition.", "Automation") as never,
          );
        });
        const legacyResult = await legacy
          .withIdentity(ALICE)
          .action(api.architect.analyzeIntent, { prompt });
        expect(legacyResult.classification, `legacy: ${prompt}`).toBe("EXECUTABLE");
        expect(legacyResult.feasibility.executable, `legacy: ${prompt}`).toBe(true);
      }
    } finally {
      restore();
    }
  });

  it("reconciles a legacy registry when an EXISTING agent execution starts (no Create Agent, no Toolbox)", async () => {
    const backend = newBackend();
    const restore = clearLlmEnv();
    try {
      // The agent already exists. Nothing below opens Create Agent or the
      // Toolbox, so only the EXECUTION itself can repair the registry.
      const { client, agentId } = await createAgent(backend, ALICE, {
        name: "Existing reporter",
        tools: [{ toolId: "http_api", toolName: "HTTP API" }],
        mode: "read-create",
      });

      // A deployment left behind by an older release: stale built-in rows.
      await backend.run(async (ctx) => {
        await ctx.db.insert(
          "tools",
          legacyBuiltin("HTTP API", "Legacy HTTP definition.", "API") as never,
        );
        await ctx.db.insert(
          "tools",
          legacyBuiltin("Web Search", "Legacy web search definition.", "Web") as never,
        );
      });
      const staleRow = rowFor(await toolRows(backend), "HTTP API");
      expect(staleRow.executor).toBeUndefined();
      expect(staleRow.executable).toBeUndefined();

      const result = await client.action(api.runtime.executeAgent, {
        agentId,
        input: "Report the status.",
      });
      expect(result.status).toBe("completed");

      // execution start → reconciliation → tool resolution: the registry the run
      // resolved against is the canonical one, and the rows are repaired.
      const rows = await toolRows(backend);
      expect(rowFor(rows, "HTTP API")).toMatchObject({
        executor: "http",
        executable: true,
        enabled: true,
      });
      expect(rowFor(rows, "Web Search")).toMatchObject({
        executor: "web_search",
        executable: true,
        enabled: true,
      });
      // Built-ins that did not exist at all are created too.
      expect(rowFor(rows, "Scheduler")).toMatchObject({
        executor: "scheduler",
        executable: true,
      });
    } finally {
      restore();
    }
  });

  it("reconciles a legacy registry on a SCHEDULED execution (the cron path fixes it too)", async () => {
    const backend = newBackend();
    const restore = clearLlmEnv();
    try {
      const { client, agentId } = await createAgent(backend, ALICE, {
        name: "Scheduled reporter",
        tools: [{ toolId: "web_search", toolName: "Web Search" }],
        mode: "read-only",
      });
      const created = await client.mutation(api.schedules.create, {
        agentId,
        name: "Legacy schedule",
        cadence: { kind: "minutes", every: 15 },
        input: "Produce the scheduled report.",
        mode: "demo",
      });

      // The stale rows an old deployment would still have when the schedule fires.
      await backend.run(async (ctx) => {
        await ctx.db.insert(
          "tools",
          legacyBuiltin("Web Search", "Legacy web search definition.", "Web") as never,
        );
        await ctx.db.insert(
          "tools",
          legacyBuiltin("HTTP API", "Legacy HTTP definition.", "API") as never,
        );
      });

      const due = await backend.mutation(internal.schedules.tick, { now: created.nextRunAt });
      expect(due.fired).toBe(1);
      await drainScheduled(backend);

      const after = await client.query(api.schedules.get, { scheduleId: created.scheduleId });
      expect(after?.lastStatus).toBe("completed");

      // The scheduled run went through the same reconciliation, before tool
      // resolution — not through a second execution engine.
      const rows = await toolRows(backend);
      expect(rowFor(rows, "Web Search")).toMatchObject({
        executor: "web_search",
        executable: true,
        enabled: true,
      });
      expect(rowFor(rows, "HTTP API")).toMatchObject({
        executor: "http",
        executable: true,
        enabled: true,
      });
    } finally {
      restore();
    }
  });

  it("TEST G — reconciliation does NOT weaken the gate: unsupported requests stay refused", async () => {
    const backend = newBackend();
    const alice = backend.withIdentity(ALICE);
    const restore = clearLlmEnv();
    try {
      // Reconcile first: the refusals below must hold with a PERFECT registry.
      await alice.mutation(api.seed.seedTools, {});

      const physical = await alice.action(api.architect.analyzeIntent, {
        prompt: "Cook pasta and bring it to my table.",
      });
      expect(physical.classification).toBe("NOT_AN_AGENT_TASK");
      expect(physical.feasibility.executable).toBe(false);

      const local = await alice.action(api.architect.analyzeIntent, {
        prompt: "Enter my PC and inspect the Windows Registry.",
      });
      expect(local.classification).toBe("REQUIRES_CAPABILITY");
      expect(local.feasibility.missingCapabilities).toContain("local_runtime");

      const database = await alice.action(api.architect.analyzeIntent, {
        prompt: "Check my database every morning.",
      });
      expect(database.classification).toBe("REQUIRES_CONFIGURATION");
      expect(database.feasibility.missingCapabilities).toContain("database");
      // The database requirement is never satisfied by the (available) web tools.
      expect(database.feasibility.requiredCapabilities).toContain("database");
      expect(database.feasibility.requiredCapabilities).not.toContain("web_research");
    } finally {
      restore();
    }
  });
});
