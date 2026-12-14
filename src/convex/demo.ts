"use node";

/**
 * Demo Mode fallbacks (mock LLM responses) — kept from V1 and used ONLY when
 * no live LLM is configured. These are clearly labelled Demo in the UI.
 *
 * The Architect and Runtime always attempt a real LLM call first; these mocks
 * are the graceful degradation path so the product is fully usable offline.
 */

import type { ChatMessage } from "./llmtypes";

function mockAnalyzeIntent(prompt: string): string {
  const lower = prompt.toLowerCase();

  let domain = "General";
  let goal = "Assist with the described task";
  let name = "Custom Agent";
  let role = "assistant";
  let tools: string[] = ["Web Search", "HTTP API"];
  let risks: string[] = ["May access external services"];
  let knowledge: string[] = ["General knowledge"];

  const isServiceNow =
    lower.includes("servicenow") || lower.includes("service now") || lower.includes("cmdb");

  if (isServiceNow) {
    domain = "IT Service Management";
    role = "IT operations analyst";
    if (lower.includes("change") || lower.includes("impact")) {
      goal = "Analyze incoming change requests, map the affected configuration items and their relationships, and flag high-risk changes for human review before approval.";
      name = "Change Impact Analyst";
      risks = ["May read change records in ServiceNow", "High-risk flags feed the approval workflow"];
      knowledge = ["ServiceNow change management policy", "CMDB relationship maps"];
    } else if (lower.includes("reconcil") || lower.includes("discover") || lower.includes("mismatch") || lower.includes("asset")) {
      goal = "Compare discovered assets against ServiceNow CMDB records, highlight mismatches and orphaned configuration items, and open update tasks to keep the CMDB accurate.";
      name = "CI Reconciliation Agent";
      risks = ["May open update tasks in ServiceNow"];
      knowledge = ["CMDB reconciliation rules", "Asset inventory policies"];
    } else {
      goal = "Audit ServiceNow CMDB data quality, identify outdated, duplicate, or missing configuration items, and deliver a recurring health report to the IT team.";
      name = "CMDB Health Auditor";
      risks = ["Reads CMDB records", "Report is sent to IT stakeholders"];
      knowledge = ["ServiceNow CMDB documentation", "CI data quality standards"];
    }
    tools = ["HTTP API", "Web Search", "Scheduler", "Email Sender"];
  } else if (lower.includes("aws") || lower.includes("cost") || lower.includes("finops") || lower.includes("cloud")) {
    domain = "FinOps";
    role = "cloud cost analyst";
    goal = "Monitor and analyze cloud infrastructure costs, detect anomalies, and provide actionable reports to optimize spending.";
    name = "AWS FinOps Monitor";
    tools = ["AWS Cost Explorer", "Web Search", "Email Sender", "Scheduler"];
    risks = ["Cost data access requires AWS permissions", "Email sends require approval"];
    knowledge = ["FinOps documentation", "AWS pricing pages"];
  } else if (lower.includes("support") || lower.includes("ticket") || lower.includes("customer")) {
    domain = "Customer Support";
    role = "support assistant";
    goal = "Triage incoming support requests, provide initial assistance from the knowledge base, and escalate complex issues to human agents with full context.";
    name = "Support Buddy";
    tools = ["Web Search", "HTTP API", "Email Sender"];
    risks = ["May access customer data", "Email sends require approval"];
    knowledge = ["Product documentation", "FAQ database"];
  } else if (lower.includes("incident") || lower.includes("alert") || lower.includes("on-call")) {
    domain = "IT Operations";
    role = "incident coordinator";
    goal = "Monitor system alerts, categorize incidents by severity, create tracking tickets, and notify the appropriate on-call engineers.";
    name = "Incident Handler";
    tools = ["HTTP API", "Scheduler", "Email Sender"];
    risks = ["Creating tickets modifies external systems"];
    knowledge = ["IT infrastructure documentation", "Escalation policies"];
  } else if (lower.includes("research") || lower.includes("sources") || lower.includes("report")) {
    domain = "Research";
    role = "research assistant";
    goal = "Gather information from web sources on a given topic, compare and cross-check sources, synthesize findings into structured reports, and cite all references.";
    name = "Research Sidekick";
    tools = ["Web Search", "HTTP API"];
    risks = ["Web search may access external sites"];
    knowledge = ["Research methodology guidelines"];
  } else if (lower.includes("hr") || lower.includes("onboard") || lower.includes("applicant") || lower.includes("employee")) {
    domain = "Human Resources";
    role = "HR operations assistant";
    goal = "Coordinate the onboarding process for new employees: track required steps, prepare orientation material, and keep stakeholders informed.";
    name = "Onboarding Coordinator";
    tools = ["HTTP API", "Email Sender", "Scheduler"];
    risks = ["Processes personal data", "Communications should be reviewed by HR"];
    knowledge = ["Onboarding checklist", "Company policies"];
  } else if (lower.includes("sales") || lower.includes("crm") || lower.includes("client") || lower.includes("proposal")) {
    domain = "Sales";
    role = "sales assistant";
    goal = "Analyze incoming customer requests, retrieve relevant account information from the CRM, and prepare a well-informed response or proposal draft.";
    name = "Sales Assistant";
    tools = ["HTTP API", "Web Search", "Email Sender"];
    risks = ["Accesses CRM customer data", "Outbound communication requires approval"];
    knowledge = ["CRM records", "Sales playbook"];
  } else {
    name = "Custom Agent";
    goal = `Process and respond to: "${prompt.substring(0, 100)}${prompt.length > 100 ? "..." : ""}"`;
    risks = ["External API calls may expose data"];
  }

  return JSON.stringify({
    goal,
    domain,
    tasks: [
      `Analyze input and determine required actions for ${domain.toLowerCase()}`,
      "Process data using configured tools",
      "Generate structured output with findings",
      "Handle edge cases gracefully",
    ],
    requiredCapabilities: ["Data analysis", "Tool orchestration", "Report generation"],
    requiredTools: tools,
    knowledgeRequirements: knowledge,
    dataRequirements: ["Input data from user or scheduled triggers"],
    actions: ["Analyze data", "Call tools", "Generate reports"],
    triggers: lower.includes("morning") || lower.includes("daily") || lower.includes("every") ? ["Scheduled (daily)"] : ["Manual trigger"],
    outputs: ["Structured report", "Summary with key findings"],
    risks,
    permissionsRequired: tools.map((t) => `${t} access`),
    missingInformation: [],
    suggestedName: name,
    suggestedDescription: goal,
    role,
  });
}

function mockGenerateSpecification(goal: string, domain: string): string {
  const lower = (goal + " " + domain).toLowerCase();

  let name = "Custom Agent";
  let role = "assistant";
  let toolIds: Array<{ toolId: string; toolName: string; enabled: boolean }> = [];
  let workflow: Array<{ id: string; type: string; name: string; description: string; toolId: string | null }> = [];
  let guardrails: string[] = [];
  let approvalRules: string[] = [];
  const permissionMode: "read-only" | "read-create" | "read-modify" | "full-access" = "read-only";
  let requiresApproval: string[] = [];
  let triggers: Array<{ type: string; config: string }> = [{ type: "manual", config: "User-triggered execution" }];

  if (lower.includes("aws") || lower.includes("cost") || lower.includes("finops")) {
    name = "AWS FinOps Monitor";
    role = "cloud cost analyst";
    toolIds = [
      { toolId: "aws_cost_explorer", toolName: "AWS Cost Explorer", enabled: true },
      { toolId: "web_search", toolName: "Web Search", enabled: true },
      { toolId: "email_sender", toolName: "Email Sender", enabled: true },
      { toolId: "scheduler", toolName: "Scheduler", enabled: true },
    ];
    workflow = [
      { id: "step_1", type: "input", name: "Scheduled trigger", description: "Runs every morning at 8:00 AM", toolId: null },
      { id: "step_2", type: "tool_call", name: "Query AWS Cost Explorer", description: "Retrieve current and previous period cost data", toolId: "aws_cost_explorer" },
      { id: "step_3", type: "reasoning", name: "Compare spending", description: "Analyze cost changes and detect anomalies above 20% threshold", toolId: null },
      { id: "step_4", type: "tool_call", name: "Search FinOps documentation", description: "Look up relevant policies and optimization recommendations", toolId: "web_search" },
      { id: "step_5", type: "reasoning", name: "Investigate root cause", description: "Analyze which services drove the cost increase and why", toolId: null },
      { id: "step_6", type: "reasoning", name: "Generate report", description: "Prepare a structured cost analysis report", toolId: null },
      { id: "step_7", type: "approval", name: "Review report", description: "Human approval before sending the report to stakeholders", toolId: null },
      { id: "step_8", type: "tool_call", name: "Send report via email", description: "Email the final report to the cloud manager", toolId: "email_sender" },
    ];
    guardrails = [
      "Never modify AWS infrastructure automatically",
      "Always compare against the previous 30-day average",
      "Flag any single-service increase above 20%",
      "Never delete or terminate resources",
    ];
    approvalRules = ["Require human approval before sending cost reports to stakeholders"];
    requiresApproval = ["Email Sender"];
    triggers = [{ type: "schedule", config: "Every morning at 8:00 AM" }];
  } else if (lower.includes("support") || lower.includes("ticket")) {
    name = "Support Buddy";
    role = "support assistant";
    toolIds = [
      { toolId: "web_search", toolName: "Web Search", enabled: true },
      { toolId: "http_api", toolName: "HTTP API", enabled: true },
      { toolId: "email_sender", toolName: "Email Sender", enabled: true },
    ];
    workflow = [
      { id: "step_1", type: "input", name: "Receive ticket", description: "New support ticket arrives from the queue", toolId: null },
      { id: "step_2", type: "reasoning", name: "Classify urgency", description: "Determine ticket severity: low, medium, high, or critical", toolId: null },
      { id: "step_3", type: "tool_call", name: "Search knowledge base", description: "Look for existing solutions to similar issues", toolId: "web_search" },
      { id: "step_4", type: "reasoning", name: "Draft response", description: "Generate a helpful response based on knowledge findings", toolId: null },
      { id: "step_5", type: "reasoning", name: "Escalation check", description: "Determine if the issue requires human intervention", toolId: null },
      { id: "step_6", type: "tool_call", name: "Update ticket", description: "Add notes and update ticket status via API", toolId: "http_api" },
    ];
    guardrails = [
      "Never share internal system credentials or API keys",
      "Always maintain a professional and empathetic tone",
      "Escalate immediately if the issue involves data loss or security",
      "Do not promise timelines or resolutions without approval",
    ];
    requiresApproval = [];
  } else if (lower.includes("servicenow") || lower.includes("cmdb") || lower.includes("configuration item")) {
    const isChange = lower.includes("change") || lower.includes("impact");
    const isReconcile = lower.includes("reconcil") || lower.includes("discover") || lower.includes("asset");
    name = isChange ? "Change Impact Analyst" : isReconcile ? "CI Reconciliation Agent" : "CMDB Health Auditor";
    role = "IT service management analyst";
    toolIds = [
      { toolId: "http_api", toolName: "HTTP API", enabled: true },
      { toolId: "web_search", toolName: "Web Search", enabled: true },
      { toolId: "scheduler", toolName: "Scheduler", enabled: true },
      { toolId: "email_sender", toolName: "Email Sender", enabled: true },
    ];
    workflow = [
      { id: "step_1", type: "input", name: "Trigger", description: isChange ? "Triggered when a change request is created or updated" : "Runs on the configured schedule", toolId: null },
      { id: "step_2", type: "tool_call", name: "Query ServiceNow records", description: "Retrieve the relevant records via API", toolId: "http_api" },
      { id: "step_3", type: "tool_call", name: "Map configuration items", description: "Resolve affected CIs and their relationships in the CMDB", toolId: "http_api" },
      { id: "step_4", type: "reasoning", name: isChange ? "Assess risk" : "Analyze data quality", description: isChange ? "Score the change risk based on blast radius and CI criticality" : "Identify outdated, duplicate, or missing configuration items", toolId: null },
      { id: "step_5", type: "tool_call", name: "Look up policy", description: "Search documentation for relevant rules", toolId: "web_search" },
      { id: "step_6", type: "reasoning", name: "Prepare findings", description: "Compile results into a structured summary", toolId: null },
      { id: "step_7", type: "approval", name: "Review before acting", description: "Human review before any record is updated or a report is sent", toolId: null },
      { id: "step_8", type: "tool_call", name: "Send report", description: "Email the findings to the ITSM team", toolId: "email_sender" },
    ];
    guardrails = [
      "Never delete or overwrite CMDB records automatically",
      "Read-only by default; only open tasks, never close incidents",
      "Always cite the source record for each finding",
      "Respect ServiceNow rate limits on API calls",
    ];
    approvalRules = ["Require human approval before updating any ServiceNow record"];
    requiresApproval = ["Email Sender"];
  } else if (lower.includes("research")) {
    name = "Research Sidekick";
    role = "research assistant";
    toolIds = [
      { toolId: "web_search", toolName: "Web Search", enabled: true },
      { toolId: "http_api", toolName: "HTTP API", enabled: true },
    ];
    workflow = [
      { id: "step_1", type: "input", name: "Receive topic", description: "The research brief and target question", toolId: null },
      { id: "step_2", type: "tool_call", name: "Search sources", description: "Find relevant sources on the topic", toolId: "web_search" },
      { id: "step_3", type: "tool_call", name: "Fetch and cross-check", description: "Fetch key pages and cross-check claims across sources", toolId: "http_api" },
      { id: "step_4", type: "reasoning", name: "Compare sources", description: "Identify agreements, contradictions, and gaps", toolId: null },
      { id: "step_5", type: "reasoning", name: "Synthesize report", description: "Write a structured report with citations", toolId: null },
      { id: "step_6", type: "output", name: "Deliver report", description: "Present findings with full source list", toolId: null },
    ];
    guardrails = [
      "Always cite sources with URLs",
      "Clearly mark disagreements between sources",
      "Never present unverified claims as facts",
    ];
    requiresApproval = [];
  } else if (lower.includes("hr") || lower.includes("onboard") || lower.includes("employee")) {
    name = "Onboarding Coordinator";
    role = "HR operations assistant";
    toolIds = [
      { toolId: "http_api", toolName: "HTTP API", enabled: true },
      { toolId: "email_sender", toolName: "Email Sender", enabled: true },
      { toolId: "scheduler", toolName: "Scheduler", enabled: true },
    ];
    workflow = [
      { id: "step_1", type: "input", name: "New hire registered", description: "A new employee record is created in HR systems", toolId: null },
      { id: "step_2", type: "reasoning", name: "Build onboarding plan", description: "Assemble role-specific onboarding steps and timelines", toolId: null },
      { id: "step_3", type: "tool_call", name: "Fetch policies", description: "Retrieve relevant company policies and checklists", toolId: "http_api" },
      { id: "step_4", type: "tool_call", name: "Schedule orientation", description: "Book orientation sessions for the first weeks", toolId: "scheduler" },
      { id: "step_5", type: "tool_call", name: "Prepare welcome package", description: "Draft welcome emails and orientation material", toolId: "email_sender" },
      { id: "step_6", type: "approval", name: "HR review", description: "HR confirms the plan before any communication is sent", toolId: null },
      { id: "step_7", type: "tool_call", name: "Send communications", description: "Send approved onboarding emails to the new hire and stakeholders", toolId: "email_sender" },
    ];
    guardrails = [
      "Never process special-category personal data without HR approval",
      "Communications are always reviewed before sending",
      "Respect privacy regulations when handling employee data",
    ];
    approvalRules = ["Require HR approval before sending any communication"];
    requiresApproval = ["Email Sender"];
  } else if (lower.includes("sales") || lower.includes("crm") || lower.includes("client")) {
    name = "Sales Assistant";
    role = "sales assistant";
    toolIds = [
      { toolId: "http_api", toolName: "HTTP API", enabled: true },
      { toolId: "web_search", toolName: "Web Search", enabled: true },
      { toolId: "email_sender", toolName: "Email Sender", enabled: true },
    ];
    workflow = [
      { id: "step_1", type: "input", name: "Receive customer request", description: "A request arrives from a customer or prospect", toolId: null },
      { id: "step_2", type: "tool_call", name: "Retrieve CRM context", description: "Fetch account, contacts, and history from the CRM", toolId: "http_api" },
      { id: "step_3", type: "reasoning", name: "Analyze request", description: "Map the request to products, pricing, and account context", toolId: null },
      { id: "step_4", type: "tool_call", name: "Research specifics", description: "Look up product details and references if needed", toolId: "web_search" },
      { id: "step_5", type: "reasoning", name: "Draft response", description: "Prepare a tailored response or proposal draft", toolId: null },
      { id: "step_6", type: "approval", name: "Sales review", description: "Sales reviews the draft before it goes to the customer", toolId: null },
      { id: "step_7", type: "tool_call", name: "Send response", description: "Deliver the approved response to the customer", toolId: "email_sender" },
    ];
    guardrails = [
      "Never share other customers' data",
      "Pricing and commitments require human approval",
      "Always base responses on verified CRM data",
    ];
    approvalRules = ["Require approval before sending any customer-facing response"];
    requiresApproval = ["Email Sender"];
  } else {
    name = "Custom Agent";
    role = "assistant";
    toolIds = [
      { toolId: "web_search", toolName: "Web Search", enabled: true },
      { toolId: "http_api", toolName: "HTTP API", enabled: true },
    ];
    workflow = [
      { id: "step_1", type: "input", name: "Receive input", description: "Process the incoming request", toolId: null },
      { id: "step_2", type: "reasoning", name: "Analyze request", description: "Understand what is being asked and plan the approach", toolId: null },
      { id: "step_3", type: "tool_call", name: "Gather information", description: "Use available tools to collect necessary data", toolId: "web_search" },
      { id: "step_4", type: "reasoning", name: "Process data", description: "Analyze and synthesize the collected information", toolId: null },
      { id: "step_5", type: "tool_call", name: "Take action", description: "Execute the required action via API", toolId: "http_api" },
      { id: "step_6", type: "output", name: "Return result", description: "Present findings in a clear, structured format", toolId: null },
    ];
    guardrails = [
      "Always verify data before taking action",
      "Maintain an audit trail of all operations",
    ];
  }

  return JSON.stringify({
    name,
    description: goal,
    goal,
    role,
    instructions: `You are ${name}, a ${role}. Your primary objective is: ${goal}.\n\nFollow these guidelines:\n1. Always prioritize accuracy and completeness\n2. Use the configured tools to gather real data\n3. Present findings in a clear, structured format\n4. When in doubt, ask for clarification\n5. Respect all guardrails and permission boundaries\n\nYou have access to: ${toolIds.map((t) => t.toolName).join(", ")}.`,
    domain: domain || "General",
    model: { provider: "openai", name: "gpt-4o", temperature: 0.3, maxTokens: 4096 },
    tools: toolIds,
    knowledge: [
      { id: "knowledge_1", name: "Domain Knowledge", type: "document", description: `Core ${domain || "domain"} knowledge base for reference` },
    ],
    memory: { type: "short-term", description: "Retains context within each execution session" },
    workflow,
    triggers,
    output: { format: "report", description: "Structured report with findings, analysis, and recommendations" },
    permissions: { mode: permissionMode, requiresApproval },
    guardrails,
    approvalRules,
    humanApproval: requiresApproval.length > 0,
    status: "draft",
  });
}

function mockExecuteAgent(agentName: string, goal: string, testInput: string): string {
  const lower = (agentName + " " + goal + " " + testInput).toLowerCase();

  const steps: Array<Record<string, unknown>> = [
    {
      type: "input",
      name: "Receive task",
      description: `Received input: "${testInput.substring(0, 80)}${testInput.length > 80 ? "..." : ""}"`,
      toolId: null,
      toolInput: null,
      output: null,
      requiresApproval: false,
    },
    {
      type: "reasoning",
      name: "Plan approach",
      description: "Deciding what data is needed and which tools to use",
      toolId: null,
      toolInput: null,
      output: `I will gather the required data using the configured tools for ${agentName}, then analyze the results against the goal: ${goal.substring(0, 80)}`,
      requiresApproval: false,
    },
  ];

  const isServiceNow = lower.includes("servicenow") || lower.includes("cmdb");
  let finalOutput = "";

  if (isServiceNow) {
    steps.push({
      type: "tool_call", name: "Query ServiceNow records", description: "Retrieving configuration items from the CMDB",
      toolId: "http_api", toolInput: { table: "cmdb_ci", filter: "active=true" }, output: null, requiresApproval: false,
    });
    steps.push({
      type: "observation", name: "CMDB snapshot", description: "Result of the CMDB query",
      toolId: null, toolInput: null,
      output: JSON.stringify({ configurationItems: 1284, outdated: 47, duplicates: 12, missingRelationships: 23, orphans: 8 }, null, 2),
      requiresApproval: false,
    });
    steps.push({
      type: "reasoning", name: "Assess data quality", description: "Comparing records against CMDB quality standards",
      toolId: null, toolInput: null,
      output: "Found 47 outdated CIs, 12 likely duplicates, and 23 missing relationships. Health score: 82% (down 4 points from last week).",
      requiresApproval: false,
    });
    steps.push({
      type: "tool_call", name: "Look up CMDB policy", description: "Searching documentation for reconciliation rules",
      toolId: "web_search", toolInput: { query: "ServiceNow CMDB data quality best practices" }, output: null, requiresApproval: false,
    });
    steps.push({
      type: "observation", name: "Policy references", description: "Relevant documentation found",
      toolId: null, toolInput: null,
      output: "Found 3 relevant docs: CI Naming Standard, Reconciliation Guidelines, Relationship Integrity Rules.",
      requiresApproval: false,
    });
    steps.push({
      type: "approval", name: "Review before updating", description: "Human approval required before any CMDB record is modified",
      toolId: null, toolInput: null, output: "82 CI updates staged and awaiting approval.", requiresApproval: true,
    });
    finalOutput = `📋 **ServiceNow CMDB Health Report — ${new Date().toLocaleDateString()}**\n\n**Overall Health Score:** 82% (↓ 4 pts vs last week)\n\n**Key Findings:**\n• Outdated CIs: 47\n• Likely duplicates: 12\n• Missing relationships: 23\n• Orphaned CIs: 8\n\n**Recommendations:**\n1. Refresh the 47 stale server CIs\n2. Merge the 12 duplicate application records\n3. Restore 23 missing relationships\n4. Investigate 8 orphaned CIs\n\n⚠️ 82 CI updates staged — awaiting human approval.`;
  } else if (lower.includes("aws") || lower.includes("cost")) {
    steps.push({
      type: "tool_call", name: "Query AWS Cost Explorer", description: "Retrieving cost and usage data",
      toolId: "aws_cost_explorer", toolInput: { timePeriod: "last-30-days", groupBy: "SERVICE" }, output: null, requiresApproval: false,
    });
    steps.push({
      type: "observation", name: "Cost snapshot", description: "Result of the cost query",
      toolId: null, toolInput: null,
      output: JSON.stringify({ totalCost: 14523.67, currency: "USD", breakdown: [
        { service: "Amazon EC2", cost: 5234.12, change: "+23.5%" },
        { service: "Amazon S3", cost: 2156.89, change: "+5.2%" },
        { service: "Amazon RDS", cost: 3421.00, change: "+31.2%" },
        { service: "AWS Lambda", cost: 1234.56, change: "-2.1%" },
      ]}, null, 2),
      requiresApproval: false,
    });
    steps.push({
      type: "reasoning", name: "Detect anomalies", description: "Comparing current costs against the 30-day average",
      toolId: null, toolInput: null,
      output: "Anomaly detected: Amazon RDS +31.2% and Amazon EC2 +23.5% (threshold: 20%). Total monthly spend: $14,523.67 (+18.3%).",
      requiresApproval: false,
    });
    steps.push({
      type: "tool_call", name: "Search FinOps documentation", description: "Looking up optimization recommendations",
      toolId: "web_search", toolInput: { query: "AWS RDS cost optimization best practices" }, output: null, requiresApproval: false,
    });
    steps.push({
      type: "observation", name: "Recommendations", description: "Relevant documentation found",
      toolId: null, toolInput: null,
      output: "Found 4 relevant documents: RDS Right-Sizing Guide, EC2 Reserved Instances, Savings Plans Overview, Multi-AZ Cost Analysis.",
      requiresApproval: false,
    });
    steps.push({
      type: "tool_call", name: "Prepare report email", description: "The report is ready to be sent to the cloud manager",
      toolId: "email_sender", toolInput: { to: "cloud-manager@company.com", subject: "Daily AWS Cost Report", body: "Automated AWS cost report. See the execution trace for the full breakdown and recommendations." }, output: null, requiresApproval: true,
    });
    finalOutput = `📊 **AWS Cost Report — ${new Date().toLocaleDateString()}**\n\n**Total Monthly Spend:** $14,523.67 (+18.3% vs previous period)\n\n**Key Findings:**\n• Amazon RDS: $3,421 (+31.2%) — new production DB deployed\n• Amazon EC2: $5,234 (+23.5%) — autoscaling policy change\n• Amazon S3: $2,157 (+5.2%) — within normal range\n\n**Recommendations:**\n1. Review RDS instance sizing\n2. Evaluate Reserved Instances for steady-state workloads\n3. Review EC2 autoscaling thresholds\n\n⚠️ Report awaiting approval before sending to the cloud manager.`;
  } else if (lower.includes("research")) {
    steps.push({
      type: "tool_call", name: "Search sources", description: "Finding relevant sources on the topic",
      toolId: "web_search", toolInput: { query: testInput.substring(0, 80) }, output: null, requiresApproval: false,
    });
    steps.push({
      type: "observation", name: "Search results", description: "Sources found",
      toolId: null, toolInput: null,
      output: "Found 5 candidate sources: 2 primary studies, 2 analyses, 1 reference overview.",
      requiresApproval: false,
    });
    steps.push({
      type: "reasoning", name: "Compare sources", description: "Cross-checking claims and identifying disagreements",
      toolId: null, toolInput: null,
      output: "Sources agree on the main trends; one analysis presents a conflicting estimate, flagged in the report.",
      requiresApproval: false,
    });
    steps.push({
      type: "output", name: "Deliver report", description: "Presenting the synthesized findings",
      toolId: null, toolInput: null, output: null, requiresApproval: false,
    });
    finalOutput = `📚 **Research Report — ${new Date().toLocaleDateString()}**\n\n**Question:** ${testInput.substring(0, 120)}\n\n**Synthesis:**\n• Main findings converge across sources\n• One conflicting estimate flagged with source references\n• All claims cited with URLs\n\n**Sources:** 5 (listed below in the execution trace).`;
  } else {
    steps.push({
      type: "tool_call", name: "Gather information", description: "Using available tools to collect relevant data",
      toolId: "web_search", toolInput: { query: testInput.substring(0, 80) }, output: null, requiresApproval: false,
    });
    steps.push({
      type: "observation", name: "Data collected", description: "Raw results from the tool call",
      toolId: null, toolInput: null,
      output: "Collected relevant information from multiple sources.",
      requiresApproval: false,
    });
    steps.push({
      type: "reasoning", name: "Process and analyze", description: "Synthesizing data into actionable insights",
      toolId: null, toolInput: null,
      output: `Analysis complete for: ${testInput.substring(0, 60)}`,
      requiresApproval: false,
    });
    steps.push({
      type: "output", name: "Deliver result", description: "Presenting the final output",
      toolId: null, toolInput: null, output: null, requiresApproval: false,
    });
    finalOutput = `Here's what I found for your request:\n\n${steps
      .filter((s) => s.output)
      .map((s) => `• ${s.name}: ${s.output}`)
      .join("\n")}\n\nThe analysis is complete. Let me know if you need anything else!`;
  }

  return JSON.stringify({
    plan: `I will process the request through ${steps.length} steps, using ${steps.filter((s) => s.type === "tool_call").length} tool calls to gather and verify information.`,
    steps,
    finalOutput,
    usedTools: steps.filter((s) => s.type === "tool_call").map((s) => s.toolId as string).filter(Boolean),
    tokenUsage: { prompt: 1250, completion: 800, total: 2050 },
    duration: 0,
  });
}

/**
 * Demo-mode entry point. Inspects the system prompt to decide which mock to
 * return (Architect analysis, spec generation, or runtime execution).
 */
export function demoCompletion(messages: ChatMessage[]): string {
  const systemMsg = messages.find((m) => m.role === "system");
  // A tool-observation turn is carried as a `tool` message; the task itself is
  // always the first user turn, so the prompt is read from there.
  const lastUserMsg = [...messages].reverse().find((m) => m.role === "user");
  const content = lastUserMsg?.content || "";
  const system = systemMsg?.content ?? "";

  if (system.includes("AgentSpecification")) {
    const goalMatch = content.match(/Goal:\s*(.+)/i);
    const domainMatch = content.match(/Domain:\s*(.+)/i);
    const goal = goalMatch?.[1]?.trim() || content.substring(0, 200);
    const domain = domainMatch?.[1]?.trim() || "General";
    return mockGenerateSpecification(goal, domain);
  }
  if (system.includes("Agent Architect")) {
    return mockAnalyzeIntent(content);
  }
  if (system.includes("AGENT RUNTIME") || system.includes("You are an AI agent")) {
    const nameMatch = system.match(/AGENT NAME:\s*(.+)/i);
    const goalMatch = system.match(/GOAL:\s*(.+)/i);
    const agentName = nameMatch?.[1]?.trim() || "Agent";
    const agentGoal = goalMatch?.[1]?.trim() || "Process request";
    return mockExecuteAgent(agentName, agentGoal, content.replace(/^Execute this task:\s*/i, ""));
  }
  return JSON.stringify({ result: "Demo Mode mock response — configure a live LLM for real AI responses." });
}
