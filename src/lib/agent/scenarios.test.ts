import { describe, expect, it } from "vitest";
import { demoCompletion } from "../../convex/demo";
import { normalizeToSpecification } from "./normalize";
import { validateSpecification, type ToolRegistryEntry } from "./validation";
import { compileSpecification } from "./compiler";
import type { AgentSpec } from "./spec";
import type { ChatMessage } from "../../convex/llmtypes";

/**
 * End-to-end Demo Mode path (no live LLM required):
 *   prompt → Architect intent analysis → AgentSpecification → validation →
 *   compilation → runtime configuration.
 * The same pure engine is used by the live path, so these tests cover the
 * Architect → Specification → Validation → Compiler chain that the runtime
 * depends on.
 */

// Built-in registry as seeded by convex/seed.ts (definitions only).
const registry: ToolRegistryEntry[] = [
  { toolId: "web_search", name: "Web Search", executor: "web_search", executable: true },
  { toolId: "http_api", name: "HTTP API", executor: "http", executable: true },
  { toolId: "scheduler", name: "Scheduler", executor: "scheduler", executable: false },
  {
    toolId: "aws_cost_explorer",
    name: "AWS Cost Explorer",
    executor: "mock",
    executable: false,
  },
  {
    toolId: "email_sender",
    name: "Email Sender",
    executor: "notify",
    executable: false,
    requiresApproval: true,
  },
  { toolId: "servicenow_api", name: "ServiceNow API", executor: "mock", executable: false },
  { toolId: "crm_lookup", name: "CRM Lookup", executor: "mock", executable: false },
];

const SYSTEM_INTENT: ChatMessage = {
  role: "system",
  content: "You are the Agent Architect inside an AI Agent Operating System.",
};

const SYSTEM_SPEC: ChatMessage = {
  role: "system",
  content:
    "You are the Agent Architect. Generate a complete AgentSpecification as JSON with tools, workflow and guardrails.",
};

function buildSpecification(prompt: string): { spec: AgentSpec; domain: string } {
  const intent = JSON.parse(
    demoCompletion([SYSTEM_INTENT, { role: "user", content: prompt }]),
  ) as { goal: string; domain: string; role?: string };

  const raw = demoCompletion([
    SYSTEM_SPEC,
    {
      role: "user",
      content: `Goal: ${intent.goal}\nDomain: ${intent.domain}\nRole: ${intent.role || "assistant"}`,
    },
  ]);

  const spec = normalizeToSpecification(JSON.parse(raw) as Record<string, unknown>, {
    domain: intent.domain,
    generator: "architect-demo",
  });
  return { spec, domain: intent.domain };
}

const SCENARIOS = [
  {
    key: "A",
    label: "AWS FinOps",
    prompt: "Crea un agente che monitori i costi AWS e rilevi anomalie.",
    expectDomain: "FinOps",
  },
  {
    key: "B",
    label: "IT support",
    prompt:
      "Crea un agente IT che utilizzi la documentazione aziendale e apra ticket nel CMDB ServiceNow.",
    expectDomain: "IT Service Management",
  },
  {
    key: "C",
    label: "Research",
    prompt:
      "Crea un agente di ricerca che cerchi informazioni online, confronti le fonti e produca un report.",
    expectDomain: "Research",
  },
  {
    key: "D",
    label: "HR onboarding",
    prompt: "Crea un agente HR che gestisca il processo di onboarding di un nuovo dipendente.",
    expectDomain: "Human Resources",
  },
  {
    key: "E",
    label: "Customer request / CRM",
    prompt:
      "Crea un agente commerciale che analizzi una richiesta cliente, recuperi informazioni dal CRM e prepari una risposta.",
    expectDomain: "Sales",
  },
] as const;

describe("demo-mode agent scenarios", () => {
  for (const scenario of SCENARIOS) {
    describe(`${scenario.key} — ${scenario.label}`, () => {
      const { spec, domain } = buildSpecification(scenario.prompt);

      it("produces a specification for the right domain", () => {
        expect(domain).toBe(scenario.expectDomain);
        expect(spec.goal.length).toBeGreaterThan(20);
        expect(spec.instructions.length).toBeGreaterThan(20);
        expect(spec.workflow.length).toBeGreaterThanOrEqual(4);
        expect(spec.guardrails.length).toBeGreaterThan(0);
      });

      it("validates and compiles into a runtime configuration", () => {
        const validation = validateSpecification(spec, registry);
        expect(validation.errors).toHaveLength(0);
        expect(validation.valid).toBe(true);

        const compiled = compileSpecification(spec, { registry, liveMode: false });
        expect(compiled.ok).toBe(true);
        expect(compiled.config?.tools.length).toBeGreaterThan(0);
        // Every bound tool resolves to a declared executor.
        for (const tool of compiled.config?.tools ?? []) {
          expect(tool.executor.length).toBeGreaterThan(0);
          expect(tool.toolId).not.toBe("");
        }
      });

      it("keeps tool ids inside the registry", () => {
        const known = new Set(registry.map((tool) => tool.toolId));
        for (const tool of spec.tools) {
          expect(known.has(tool.toolId)).toBe(true);
        }
      });
    });
  }

  it("generates genuinely different specifications per scenario", () => {
    const specs = SCENARIOS.map((scenario) => buildSpecification(scenario.prompt).spec);

    const names = specs.map((spec) => spec.name);
    expect(new Set(names).size).toBe(SCENARIOS.length);

    const goals = specs.map((spec) => spec.goal);
    expect(new Set(goals).size).toBe(SCENARIOS.length);

    // Execution-relevant configuration must differ too, not just the labels.
    const toolSignatures = specs.map((spec) =>
      spec.tools
        .map((tool) => tool.toolId)
        .sort()
        .join(","),
    );
    expect(new Set(toolSignatures).size).toBeGreaterThan(1);
  });

  it("routes consequential actions through human approval", () => {
    const { spec } = buildSpecification(SCENARIOS[0].prompt);
    const compiled = compileSpecification(spec, { registry, liveMode: false });
    const email = compiled.config?.tools.find((tool) => tool.toolId === "email_sender");
    expect(email?.requiresApproval).toBe(true);
    expect(spec.permissions.requiresApproval.length).toBeGreaterThan(0);
  });
});
