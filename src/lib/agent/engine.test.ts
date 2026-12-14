import { describe, expect, it } from "vitest";
import { emptySpec } from "./spec";
import { normalizeToSpecification } from "./normalize";
import { validateSpecification, type ToolRegistryEntry } from "./validation";
import { compileSpecification, DEFAULT_MAX_ITERATIONS, DEFAULT_STEP_TIMEOUT_MS } from "./compiler";
import {
  EMBEDDING_DIM,
  buildIndex,
  chunkText,
  embedText,
  extractTextFromFile,
  formatContext,
  retrieve,
} from "./knowledge";
import { getExecutor, runTool } from "./executors";

const registry: ToolRegistryEntry[] = [
  {
    toolId: "web_search",
    name: "Web Search",
    description: "Search the web",
    executor: "web_search",
    executable: true,
    requiresApproval: false,
    inputSchema: { type: "object" },
  },
  {
    toolId: "email_sender",
    name: "Email Sender",
    description: "Send an email",
    executor: "notify",
    executable: false,
    requiresApproval: true,
    inputSchema: { type: "object" },
  },
];

function validSpec() {
  return {
    ...emptySpec(),
    name: "Cost Watcher",
    description: "Watches cloud spend",
    goal: "Detect cost anomalies and report them",
    instructions: "Compare against the previous 30 days and flag increases above 20%.",
    tools: [{ toolId: "web_search", toolName: "Web Search", enabled: true }],
  };
}

describe("normalizeToSpecification", () => {
  it("repairs missing and malformed fields into a canonical spec", () => {
    const spec = normalizeToSpecification({
      goal: "Do something useful",
      permissions: { mode: "superuser" },
      tools: [{ toolName: "Web Search" }],
    });

    expect(spec.name).toBe("Untitled Agent");
    expect(spec.goal).toBe("Do something useful");
    expect(spec.model.provider).toBe("openai");
    expect(spec.model.name).toBe("gpt-4o");
    // Invalid permission modes fall back to the safest option.
    expect(spec.permissions.mode).toBe("read-only");
    expect(spec.tools).toHaveLength(1);
    expect(spec.tools[0].enabled).toBe(true);
    expect(spec.tools[0].toolId).toBe("web_search");
    expect(spec.version).toBe(1);
  });
});

describe("validateSpecification", () => {
  it("reports missing required fields", () => {
    const result = validateSpecification({ ...emptySpec(), name: "", goal: "" }, registry);
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it("accepts a specification whose tools resolve in the registry", () => {
    const result = validateSpecification(validSpec(), registry);
    expect(result.errors).toHaveLength(0);
    expect(result.valid).toBe(true);
  });

  it("rejects tools that do not resolve in the registry", () => {
    const spec = {
      ...validSpec(),
      tools: [{ toolId: "does_not_exist", toolName: "Ghost Tool", enabled: true }],
    };
    const result = validateSpecification(spec, registry);
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });
});

describe("compileSpecification", () => {
  it("binds tools through the registry and applies runtime defaults", () => {
    const result = compileSpecification(validSpec(), { registry, liveMode: false });

    expect(result.ok).toBe(true);
    const config = result.config;
    expect(config).not.toBeNull();
    expect(config?.mode).toBe("demo");
    expect(config?.limits.maxIterations).toBe(DEFAULT_MAX_ITERATIONS);
    expect(config?.limits.stepTimeoutMs).toBe(DEFAULT_STEP_TIMEOUT_MS);
    expect(config?.tools).toHaveLength(1);
    expect(config?.tools[0].executor).toBe("web_search");
    expect(config?.tools[0].executable).toBe(true);
    expect(config?.model.temperature).toBe(0.3);
  });

  it("fails with readable errors for an invalid specification", () => {
    const result = compileSpecification({ ...validSpec(), goal: "" }, { registry, liveMode: true });
    expect(result.ok).toBe(false);
    expect(result.config).toBeNull();
    expect(result.errors.length).toBeGreaterThan(0);
  });
});

describe("knowledge pipeline", () => {
  const longText = Array.from(
    { length: 40 },
    (_, i) =>
      `Section ${i}. The reconciliation of configuration items requires reviewing orphan records and duplicates carefully.`,
  ).join("\n\n");

  it("extracts, chunks and embeds documents", () => {
    const text = extractTextFromFile({ name: "policy.md", text: "# Title\n\nSome **markdown** body." });
    expect(text).not.toContain("#");
    expect(text).not.toContain("**");

    expect(() => extractTextFromFile({ name: "spec.pdf", text: "binary" })).toThrow();

    const chunks = chunkText(longText);
    expect(chunks.length).toBeGreaterThan(1);

    const vector = embedText("configuration item reconciliation");
    expect(vector).toHaveLength(EMBEDDING_DIM);
    const norm = Math.sqrt(vector.reduce((sum, v) => sum + v * v, 0));
    expect(norm).toBeCloseTo(1, 5);
  });

  it("retrieves the most relevant chunk first", () => {
    const chunks = buildIndex("doc_1", "FinOps Handbook", [
      "Amazon EC2 reserved instances reduce steady-state compute cost.",
      "The onboarding checklist covers laptop provisioning and payroll setup.",
    ]);

    const results = retrieve("How do reserved instances reduce EC2 cost?", [
      { id: "doc_1", name: "FinOps Handbook", chunks },
    ]);

    expect(results.length).toBeGreaterThan(0);
    expect(results[0].text).toContain("reserved instances");
    expect(formatContext(results)).toContain("FinOps Handbook");
  });
});

describe("tool executors", () => {
  it("returns the tool's demo payload in Demo Mode", async () => {
    const result = await runTool(
      getExecutor("mock"),
      {},
      { mode: "demo", mockResponse: { status: 200, data: "demo" }, timeoutMs: 1000 },
      1,
    );
    expect(result.ok).toBe(true);
    expect(result.output).toEqual({ status: 200, data: "demo" });
  });

  it("falls back to the mock executor for unknown executor ids", () => {
    expect(getExecutor("not_configured").id).toBe("mock");
    expect(getExecutor(undefined).id).toBe("mock");
  });

  it("fails explicitly instead of faking delivery for unavailable live tools", async () => {
    const result = await runTool(
      getExecutor("notify"),
      { to: "someone@example.com" },
      { mode: "live", timeoutMs: 1000 },
      1,
    );
    expect(result.ok).toBe(false);
    expect(result.error).toBeTruthy();
  });
});
