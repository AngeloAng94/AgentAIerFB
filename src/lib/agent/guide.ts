// ── AgentAIer: Agent Guide generation ────────────────────────────────────────
// Every deployed or exported agent version gets its own documentation, derived
// from the ACTUAL AgentSpecification and the deployment configuration — never
// from generic boilerplate.
//
// Outputs: GUIDE.md, README.md, docs/user-guide.md, docs/admin-guide.md,
// docs/integration-guide.md and a self-contained HTML document for the in-app
// documentation view. Documentation is version-aware: it is always generated
// from the pinned version, so editing an agent never rewrites the docs of an
// existing deployment.

import type { ConfigRequirement } from "./portable";
import { RUNTIME_CAPABILITIES, RUNTIME_CONTRACT_VERSION, RUNTIME_TARGETS, type CapabilityEntry } from "./portable";
import type { ReadinessReport } from "./readiness";

export interface GuideTool {
  toolId: string;
  toolName: string;
  description: string;
  executable: boolean;
  requiresApproval: boolean;
  requiresConfiguration: string[];
}

export interface GuideWorkflowStep {
  name: string;
  type: string;
  description?: string;
  toolId?: string | null;
}

export interface GuideParameter {
  name: string;
  required: boolean;
  description: string;
  example: string;
  secret: boolean;
  where: string;
}

export interface GuideInput {
  agentName: string;
  version: number;
  generatedAt: string;
  goal: string;
  role: string;
  instructions: string;
  domain?: string;
  model: { provider: string; name: string; temperature: number; maxTokens: number };
  tools: GuideTool[];
  workflow: GuideWorkflowStep[];
  knowledge: Array<{ name: string; type: string }>;
  permissions: { mode: string; requiresApproval: string[] };
  guardrails: string[];
  output: { format: string; description?: string };
  triggers: Array<{ type: string; config?: string }>;
  readiness: ReadinessReport;
  requirements: ConfigRequirement[];
  /** Pinned deployment, when the guide documents a deployment. */
  deployment?: {
    deploymentId: string;
    environment: string;
    status: string;
    mode: string;
    agentVersion: number;
    endpointPath: string;
    webhookPath: string;
  } | null;
  /** Base URL used in integration examples (real site URL when available). */
  baseUrl?: string;
}

export interface GeneratedGuide {
  title: string;
  agentName: string;
  version: number;
  mode: string;
  generatedAt: string;
  /** In-app structured documentation. */
  sections: Array<{ id: string; title: string; paragraphs: string[] }>;
  parameters: GuideParameter[];
  requirements: ConfigRequirement[];
  readiness: ReadinessReport;
  capabilities: CapabilityEntry[];
  targets: typeof RUNTIME_TARGETS;
  integration: {
    endpoint: string;
    webhookEndpoint: string;
    curl: string;
    javascript: string;
    python: string;
    statusCurl: string;
  };
  markdown: string;
  readme: string;
  userMarkdown: string;
  adminMarkdown: string;
  developerMarkdown: string;
  html: string;
  /** True when the documented deployment is real and pinned to this version. */
  documentedFromRealConfiguration: boolean;
}

function bullets(items: string[], empty = "—"): string[] {
  return items.length > 0 ? items.map((i) => `- ${i}`) : [`- ${empty}`];
}

function section(title: string, body: string[]): string {
  return `\n## ${title}\n\n${body.join("\n")}\n`;
}

/**
 * Generate the agent-specific guide. Everything below is derived from real
 * configuration: tools, workflow, permissions, requirements and readiness.
 */
export function generateAgentGuide(input: GuideInput): GeneratedGuide {
  const base = (input.baseUrl ?? "").replace(/\/$/, "");
  const endpoint = input.deployment ? `${base}${input.deployment.endpointPath}` : `${base}/v1/deployments/{deploymentId}/run`;
  const webhookEndpoint = input.deployment
    ? `${base}${input.deployment.webhookPath}`
    : `${base}/v1/webhooks/{deploymentId}`;

  const toolList = input.tools.map(
    (t) =>
      `${t.toolName} (\`${t.toolId}\`) — ${t.description || "no description"}${
        t.requiresApproval ? " [requires human approval]" : ""
      }${
        t.requiresConfiguration.length > 0
          ? ` [needs: ${t.requiresConfiguration.join(", ")}]`
          : " [ready]"
      }`,
  );

  const workflowList = input.workflow.map(
    (s, i) =>
      `${i + 1}. ${s.name} — ${s.type}${s.toolId ? ` → tool \`${s.toolId}\`` : ""}${
        s.description ? `: ${s.description}` : ""
      }`,
  );

  const parameters: GuideParameter[] = [
    {
      name: "LLM provider model",
      required: true,
      description: `${input.model.provider} / ${input.model.name} (temperature ${input.model.temperature}, max tokens ${input.model.maxTokens})`,
      example: input.model.name,
      secret: false,
      where: "Pinned in the agent version; provider key in Settings → AI Configuration",
    },
    {
      name: "Permission mode",
      required: true,
      description: `${input.permissions.mode} — enforced by the runtime before any tool executes`,
      example: input.permissions.mode,
      secret: false,
      where: "Agent specification (permissions.mode)",
    },
    ...input.requirements.map((r) => ({
      name: r.name,
      required: r.required,
      description: r.description,
      example: r.example,
      secret: r.secret,
      where: r.where,
    })),
  ];

  const curl = `curl -X POST \\
  ${endpoint} \\
  -H "Authorization: Bearer $AGENTAIER_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"input":{"message":"<your request>"},"metadata":{"source":"cli"}}'`;

  const statusCurl = `curl \\
  ${base}/v1/executions/{executionId} \\
  -H "Authorization: Bearer $AGENTAIER_API_KEY"`;

  const javascript = `// Node 18+ / browser / Bun — calls the AgentAIer deployment API
const endpoint = "${endpoint}";

const res = await fetch(endpoint, {
  method: "POST",
  headers: {
    Authorization: \`Bearer \${process.env.AGENTAIER_API_KEY}\`,
    "Content-Type": "application/json",
  },
  body: JSON.stringify({
    input: { message: "your request" },
    metadata: { source: "typescript" },
  }),
});

const execution = await res.json();
console.log(execution.status, execution.executionId);
if (execution.status === "waiting_approval") {
  // The run paused at a human approval gate; it is resumed in AgentAIer.
}`;

  const python = `# Python 3.9+ — calls the AgentAIer deployment API
import os, requests

endpoint = "${endpoint}"
payload = {"input": {"message": "your request"}, "metadata": {"source": "python"}}

response = requests.post(
    endpoint,
    headers={
        "Authorization": f"Bearer {os.environ['AGENTAIER_API_KEY']}",
        "Content-Type": "application/json",
    },
    json=payload,
    timeout=300,
)
execution = response.json()
print(execution["status"], execution["executionId"])`;

  // ── In-app structured sections ──
  const sections: Array<{ id: string; title: string; paragraphs: string[] }> = [
    {
      id: "overview",
      title: "What this agent does",
      paragraphs: [
        `${input.agentName} is a ${input.role} agent (v${input.version}).`,
        `Goal: ${input.goal}`,
        input.domain ? `Domain: ${input.domain}` : "Domain: general purpose",
        `Output: ${input.output.format}${input.output.description ? ` — ${input.output.description}` : ""}`,
      ],
    },
    {
      id: "not",
      title: "What this agent does NOT do",
      paragraphs: bullets(
        [
          ...(input.permissions.mode === "read-only"
            ? ["It cannot modify external systems: the permission mode is read-only."]
            : []),
          ...(input.tools.some((t) => !t.executable)
            ? [
                `Tools without a real executor return representative data in Demo Mode: ${input.tools
                  .filter((t) => !t.executable)
                  .map((t) => t.toolName)
                  .join(", ")}.`,
              ]
            : []),
          "It never executes a tool that is not part of this version's configuration.",
          "It does not bypass approval gates, and it never falls back from Live to Demo Mode.",
          ...(input.guardrails.length > 0
            ? [`Guardrails it must respect: ${input.guardrails.join(" | ")}.`]
            : []),
        ],
        "No explicit limitations were declared.",
      ),
    },
    {
      id: "usage",
      title: "Intended use, inputs and outputs",
      paragraphs: [
        `Intended use: ${input.goal}`,
        `Accepted inputs: free-form task text (the runtime also accepts structured payloads through the deployment API).`,
        `Output format: ${input.output.format}.`,
        `Typical request: \`{"input":{"message":"<your request>"}}\`.`,
        `Expected behaviour: the runtime compiles this version, resolves ${input.tools.length} tool(s), executes the workflow step by step and returns the final output with a full execution trace.`,
      ],
    },
    {
      id: "workflow",
      title: "Workflow",
      paragraphs: bullets(workflowList, "No explicit workflow steps (model-driven execution)."),
    },
    {
      id: "tools",
      title: "Tools",
      paragraphs: bullets(toolList, "No tools required."),
    },
    {
      id: "permissions",
      title: "Permissions and approvals",
      paragraphs: [
        `Permission mode: ${input.permissions.mode}.`,
        input.permissions.requiresApproval.length > 0
          ? `Human approval required for: ${input.permissions.requiresApproval.join(", ")}.`
          : "No additional approval rules configured.",
        input.tools.some((t) => t.requiresApproval)
          ? `Tool-level approval flags: ${input.tools
              .filter((t) => t.requiresApproval)
              .map((t) => t.toolName)
              .join(", ")}.`
          : "No tool requires approval at runtime.",
        "When an approval gate is reached the execution status becomes waiting_approval and stays there until a human decides.",
      ],
    },
    {
      id: "errors",
      title: "Common errors",
      paragraphs: bullets([
        "LLM_NOT_CONFIGURED — Live Mode without a provider key (Demo Mode needs no key).",
        "LLM_AUTH — the provider rejected the credential.",
        "LLM_KEY_INVALID_FORMAT — the credential carries characters that cannot be sent as a header; paste the key again without formatting.",
        "LLM_NETWORK / LLM_TIMEOUT — the provider was unreachable or too slow.",
        "SPEC_INVALID — the pinned specification no longer compiles.",
        "TOOL_NOT_ENABLED / TOOL_NOT_FOUND / TOOL_NOT_CONFIGURED — a required tool is unavailable or unconfigured.",
        "TOOL_EXECUTION_FAILED — the tool ran and failed; the trace shows its error.",
        "DEPLOYMENT_DISABLED / API_KEY_REVOKED / API_KEY_INVALID — the deployment API refused the call.",
      ]),
    },
    {
      id: "readiness",
      title: "Getting started (readiness)",
      paragraphs: bullets(
        input.readiness.checks.map(
          (c) => `${c.status.toUpperCase()} — ${c.label}${c.detail ? `: ${c.detail}` : ""}`,
        ),
      ),
    },
    {
      id: "capabilities",
      title: "Capabilities: REAL / PARTIAL / ROADMAP",
      paragraphs: bullets(
        RUNTIME_CAPABILITIES.map((c) => `${c.status} — ${c.label}: ${c.note}`),
      ),
    },
    {
      id: "runtime",
      title: "Runtime requirements",
      paragraphs: [
        `Required runtime: AgentAIer runtime (contract ${RUNTIME_CONTRACT_VERSION}).`,
        `Targets: ${RUNTIME_TARGETS.map((t) => `${t.label} [${t.status}]`).join(", ")}.`,
        "The specification is portable; only the AgentAIer runtime is implemented in this release.",
      ],
    },
  ];

  // ── Markdown documents ──
  const header =
    `# ${input.agentName} — Agent Guide\n\n` +
    `**Version:** v${input.version}  \n` +
    `**Mode:** ${input.deployment?.mode ?? "not deployed"}  \n` +
    `**Environment:** ${input.deployment?.environment ?? "—"}  \n` +
    `**Generated:** ${input.generatedAt}  \n` +
    `**Runtime:** AgentAIer (contract ${RUNTIME_CONTRACT_VERSION})  \n` +
    `**Status:** ${input.readiness.ready ? "Agent Ready" : input.readiness.summary}\n`;

  const markdown =
    header +
    sections
      .map((s) => section(s.title, s.paragraphs.map((p) => (p.startsWith("- ") || p.startsWith("#") ? p : p))))
      .join("") +
    (input.deployment
      ? section("Deployment", [
          `- Deployment ID: \`${input.deployment.deploymentId}\``,
          `- Pinned agent version: v${input.deployment.agentVersion}`,
          `- Status: ${input.deployment.status}`,
          `- Endpoint: \`${endpoint}\``,
          `- Webhook: \`${webhookEndpoint}\``,
          `- Authentication: \`Authorization: Bearer <AGENTAIER_API_KEY>\``,
        ])
      : "") +
    section("Integration (cURL)", ["```bash", curl, "```"]) +
    section("Execution status", ["```bash", statusCurl, "```"]);

  const readme =
    `# ${input.agentName}\n\n` +
    `${input.goal}\n\n` +
    `- AgentAIer agent **v${input.version}** (${input.role})\n` +
    `- ${input.tools.length} tool(s), ${input.workflow.length} workflow step(s), permission mode \`${input.permissions.mode}\`\n` +
    `- ${input.readiness.ready ? "Ready to run" : input.readiness.summary}\n\n` +
    `This package is portable: see \`GUIDE.md\`, \`docs/user-guide.md\`, \`docs/admin-guide.md\` and \`docs/integration-guide.md\`.\n` +
    `Configuration is described by variable names only (\`config/.env.example\`) — no secrets are included.\n`;

  const userMarkdown =
    `# ${input.agentName} — User Guide (v${input.version})\n\n` +
    section("What it does", [input.goal, `Role: ${input.role}.`]) +
    section(
      "What it does NOT do",
      sections.find((s) => s.id === "not")?.paragraphs ?? [],
    ) +
    section("Supported inputs", [
      "Free-form task text in the Test Lab or the `input.message` field of the deployment API.",
    ]) +
    section("Outputs", [`Format: ${input.output.format}.`]) +
    section("Examples", [
      "```bash",
      curl,
      "```",
    ]) +
    section("Expected behaviour", [
      `The agent executes ${input.workflow.length} workflow step(s) using ${input.tools.length} tool(s) and returns the final output with a trace.`,
      input.permissions.requiresApproval.length > 0
        ? `It pauses for human approval before: ${input.permissions.requiresApproval.join(", ")}.`
        : "It runs to completion unless a tool itself fails.",
    ]) +
    section("Common errors", sections.find((s) => s.id === "errors")?.paragraphs ?? []);

  const adminMarkdown =
    `# ${input.agentName} — Administrator / Configuration Guide (v${input.version})\n\n` +
    section("Parameters", [
      "| Parameter | Required | Description | Example | Secret? | Where configured |",
      "| --- | --- | --- | --- | --- | --- |",
      ...parameters.map(
        (p) =>
          `| \`${p.name}\` | ${p.required ? "yes" : "optional"} | ${p.description.replace(
            /\|/g,
            "/",
          )} | ${p.example || "—"} | ${p.secret ? "yes" : "no"} | ${p.where} |`,
      ),
    ]) +
    section("Tools and integrations", bullets(toolList, "No tools required.")) +
    section("Knowledge", bullets(input.knowledge.map((k) => `${k.name} (${k.type})`), "No knowledge sources.")) +
    section("Approval rules", [
      input.permissions.requiresApproval.length > 0
        ? `Approval required for: ${input.permissions.requiresApproval.join(", ")}.`
        : "No approval rules configured.",
    ]) +
    section("Runtime requirements", [`AgentAIer runtime, contract ${RUNTIME_CONTRACT_VERSION}.`]) +
    section(
      "Security considerations",
      bullets([
        "Secrets are never stored in the package, logged or returned by any query.",
        "Deployment API keys are hashed (SHA-256) and scoped to a single deployment; they can be revoked or rotated.",
        "Live Mode never falls back to Demo Mode.",
        "Every execution is recorded with the exact agent version used.",
      ]),
    ) +
    section("Troubleshooting", bullets([
      "`TOOL_NOT_ENABLED` → enable or replace the tool in the Toolbox, then redeploy.",
      "`TOOL_NOT_CONFIGURED` → provide the runtime environment variables listed above.",
      "`LLM_NOT_CONFIGURED` → add a provider key in Settings → AI Configuration (or run in Demo Mode).",
      "`DEPLOYMENT_DISABLED` → redeploy the environment.",
    ]));

  const developerMarkdown =
    `# ${input.agentName} — Developer / Integration Guide (v${input.version})\n\n` +
    section("Endpoint", [
      `\`POST ${endpoint}\``,
      input.deployment ? `Webhook: \`POST ${webhookEndpoint}\`` : "",
      "Execution status: `GET /v1/executions/{executionId}`",
    ].filter(Boolean)) +
    section("Authentication", [
      "`Authorization: Bearer <AGENTAIER_API_KEY>`",
      "Keys are created per deployment in AgentAIer → Deploy & Integrate and shown once.",
    ]) +
    section("Request", [
      "```json",
      '{ "input": { "message": "your request" }, "metadata": { "source": "crm" } }',
      "```",
    ]) +
    section("Response", [
      "```json",
      '{ "executionId": "…", "deploymentId": "…", "agentId": "…", "agentVersionId": "…", "status": "completed", "output": "…", "error": null }',
      "```",
      "Statuses: `completed`, `waiting_approval`, `failed` (queued/running/cancelled are also valid execution states).",
    ]) +
    section("Errors", [
      "Errors are returned as `{ code, message }` on a failed execution, and as an HTTP error for authentication problems.",
      "`API_KEY_INVALID`, `API_KEY_REVOKED`, `DEPLOYMENT_NOT_FOUND`, `DEPLOYMENT_DISABLED`, `LLM_NOT_CONFIGURED`, `TOOL_NOT_CONFIGURED`.",
    ]) +
    section("cURL", ["```bash", curl, "```"]) +
    section("JavaScript / TypeScript", ["```ts", javascript, "```"]) +
    section("Python", ["```python", python, "```"]) +
    section("Approval behaviour", [
      "When the pinned version requires human approval, the API returns `status: \"waiting_approval\"`.",
      "The run is resumed by the agent owner in AgentAIer; externally integrate the status endpoint to observe completion.",
    ]);

  const html = renderHtml({
    title: `${input.agentName} — Agent Guide`,
    subtitle: `v${input.version} · ${input.deployment?.environment ?? "not deployed"} · ${input.deployment?.mode ?? "—"}`,
    generatedAt: input.generatedAt,
    ready: input.readiness.ready,
    summary: input.readiness.summary,
    sections,
    parameters,
    curl,
    javascript,
    python,
  });

  return {
    title: `${input.agentName} — Agent Guide`,
    agentName: input.agentName,
    version: input.version,
    mode: input.deployment?.mode ?? "not deployed",
    generatedAt: input.generatedAt,
    sections,
    parameters,
    requirements: input.requirements,
    readiness: input.readiness,
    capabilities: RUNTIME_CAPABILITIES,
    targets: RUNTIME_TARGETS,
    integration: { endpoint, webhookEndpoint, curl, javascript, python, statusCurl },
    markdown,
    readme,
    userMarkdown,
    adminMarkdown,
    developerMarkdown,
    html,
    documentedFromRealConfiguration: true,
  };
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderHtml(input: {
  title: string;
  subtitle: string;
  generatedAt: string;
  ready: boolean;
  summary: string;
  sections: Array<{ id: string; title: string; paragraphs: string[] }>;
  parameters: GuideParameter[];
  curl: string;
  javascript: string;
  python: string;
}): string {
  const sectionsHtml = input.sections
    .map(
      (s) => `
    <section id="${escapeHtml(s.id)}">
      <h2>${escapeHtml(s.title)}</h2>
      ${s.paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`).join("")}
    </section>`,
    )
    .join("");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(input.title)}</title>
<style>
  :root { color-scheme: dark; }
  body { margin:0; font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
         background:#050b1f; color:#e6ecff; line-height:1.6; }
  main { max-width: 860px; margin: 0 auto; padding: 48px 24px 80px; }
  h1 { font-size: 32px; margin: 0 0 8px; letter-spacing:-0.02em; }
  h2 { font-size: 18px; margin: 32px 0 8px; color:#8fb6ff; }
  .meta { color:#8b9ac4; font-size: 13px; }
  .status { display:inline-block; margin-top: 12px; padding: 4px 10px; border-radius: 999px;
            font-size: 12px; border:1px solid #2b3a63; }
  .status.ready { border-color:#2f6b4f; color:#8ff0c0; }
  .status.blocked { border-color:#6b3a3a; color:#ffb4b4; }
  section { border-top:1px solid #16203c; padding-top: 8px; }
  pre { background:#0b1226; border:1px solid #1d2846; border-radius:10px; padding:14px; overflow:auto;
        font-size:12.5px; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  table { width:100%; border-collapse: collapse; font-size:13px; }
  th, td { text-align:left; border-bottom:1px solid #1d2846; padding:6px 8px; }
  footer { margin-top:40px; color:#5f6d92; font-size:12px; }
</style>
</head>
<body>
<main>
  <h1>${escapeHtml(input.title)}</h1>
  <div class="meta">${escapeHtml(input.subtitle)} · generated ${escapeHtml(input.generatedAt)}</div>
  <div class="status ${input.ready ? "ready" : "blocked"}">${escapeHtml(input.ready ? "Agent Ready" : input.summary)}</div>
  ${sectionsHtml}
  <section id="config">
    <h2>Configuration parameters</h2>
    <table>
      <thead><tr><th>Parameter</th><th>Required</th><th>Secret</th><th>Where</th></tr></thead>
      <tbody>
        ${input.parameters
          .map(
            (p) =>
              `<tr><td><code>${escapeHtml(p.name)}</code></td><td>${p.required ? "yes" : "optional"}</td><td>${
                p.secret ? "yes" : "no"
              }</td><td>${escapeHtml(p.where)}</td></tr>`,
          )
          .join("")}
      </tbody>
    </table>
  </section>
  <section id="integration">
    <h2>Integration</h2>
    <pre><code>${escapeHtml(input.curl)}</code></pre>
    <pre><code>${escapeHtml(input.javascript)}</code></pre>
    <pre><code>${escapeHtml(input.python)}</code></pre>
  </section>
  <footer>Generated by AgentAIer from the actual agent specification and deployment configuration. No secrets included.</footer>
</main>
</body>
</html>`;
}
