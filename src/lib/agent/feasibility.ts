// ── AgentAIer: Architect intent & capability feasibility gate ────────────────
//
// The Architect must not blindly turn every natural-language request into an
// agent. Before an AgentSpecification is generated, this gate decides whether
// THIS deployment can actually execute what was asked for.
//
// It is deliberately DETERMINISTIC: no LLM call, no keyword soup as a "reasoning
// engine" — a small, auditable decision table over (a) what kind of task the
// request is and (b) which capabilities this deployment really has (derived
// from the tool registry). An LLM is only consulted AFTER the gate says the task
// is executable.
//
// Classifications:
//   EXECUTABLE             — required capabilities are available
//   REQUIRES_CONFIGURATION — supported, but a credential/tool config is missing
//   REQUIRES_CAPABILITY    — intent understood, the deployment lacks the tool
//   NOT_AN_AGENT_TASK      — physical-world action (outside the execution model)
//
// Intent preservation is a contract, not a suggestion: the result carries the
// ORIGINAL request verbatim, and a non-executable request never produces a
// specification — the Architect never substitutes "web search + HTTP API" for
// something the user actually asked for.

/**
 * Honest refusal wording for the case where the registry CONTAINS the tool but
 * the row is not currently executable (a stale built-in row, or a tool the
 * administrator disabled). Distinct from "this deployment has no such tool",
 * because the fix is different: reconcile/configure, not add a new capability.
 */
export const CAPABILITY_PRESENT_BUT_UNAVAILABLE =
  "Required capability exists in the tool registry but is not currently executable or enabled. The tool registry may require reconciliation or configuration.";

/** Short clause appended to the other classifications for the same case. */
function presentButUnavailableNote(id: CapabilityId): string {
  return ` The ${id} tool exists in the tool registry but is not currently executable or enabled; the registry may require reconciliation or configuration.`;
}

export const ARCHITECT_CLASSIFICATIONS = [
  "EXECUTABLE",
  "REQUIRES_CONFIGURATION",
  "REQUIRES_CAPABILITY",
  "NOT_AN_AGENT_TASK",
] as const;

export type ArchitectClassification = (typeof ARCHITECT_CLASSIFICATIONS)[number];

/** What the user is actually asking for (never what the product would prefer). */
export type ArchitectIntentKind =
  | "information" // explain / how-to / research / summarize (an LLM can answer)
  | "code_generation" // write a script/query/code (a coding task, not an action)
  | "digital_action" // call APIs, monitor, report, schedule
  | "data_access" // read a database/data store
  | "local_system_action" // act on the user's own machine/OS/files
  | "notification" // send an email/message to a human
  | "physical_world"; // act in the physical world

/** Capability ids used to explain what is available and what is missing. */
export type CapabilityId =
  | "llm"
  | "web_research"
  | "http_api"
  | "scheduler"
  | "notification"
  | "database"
  | "local_runtime"
  | "physical_world";

/**
 * What this deployment can really do. Derived from the tool registry, so a
 * capability appears here only when a tool with a real executor exists.
 */
export interface CapabilitySnapshot {
  liveLlm: boolean;
  webResearch: boolean;
  httpApi: boolean;
  scheduler: boolean;
  /** Real notification/email delivery is wired (a notify executor exists). */
  notification: boolean;
  /** A real database/data-store connector is configured. */
  database: boolean;
  /**
   * Acting on the user's own machine. FALSE here on purpose: no executor in the
   * registry can reach a user device, and adding one means adding an executor
   * and revisiting this gate — it can never be assumed.
   */
  localRuntime: boolean;
  /** Acting in the physical world. No executor can do this, by construction. */
  physicalWorld: boolean;
  /** Capability ids that are available right now. */
  available: CapabilityId[];
  /**
   * Capability ids the registry KNOWS ABOUT but that are not currently usable:
   * the tool exists, yet it is disabled or has no executable executor (a stale
   * built-in row, or a tool an administrator switched off). Reported separately
   * so a refusal can say "this exists but is not executable/enabled" instead of
   * claiming the deployment has no such tool at all.
   */
  unavailable: CapabilityId[];
}

export interface FeasibilityResult {
  classification: ArchitectClassification;
  /** True only for EXECUTABLE. */
  executable: boolean;
  /** The user's request, verbatim. Intent preservation starts here. */
  request: string;
  intent: { kind: ArchitectIntentKind; description: string };
  requiredCapabilities: CapabilityId[];
  availableCapabilities: CapabilityId[];
  missingCapabilities: CapabilityId[];
  /** Human-readable explanation shown to the user. */
  reason: string;
  /** Optional, concrete next step (never a silent substitution). */
  nextStep?: string;
  /**
   * Always empty: a missing capability is reported, never replaced by a
   * different one (no "database → web search" rewrites).
   */
  substitutedCapabilities: CapabilityId[];
  /** `request` is carried through unchanged into any generated specification. */
  intentPreserved: true;
}

// ── Tool registry → capability snapshot ──────────────────────────────────────

export interface ToolDescriptor {
  name: string;
  description?: string;
  category?: string;
  executor?: string;
  executable?: boolean;
  /** A disabled tool exists in the registry but provides nothing right now. */
  enabled?: boolean;
  requiresConfiguration?: string[];
}

const DATABASE_HINTS =
  /\b(sql|database|data ?store|postgres|postgresql|mysql|mariadb|mongodb|mssql|oracle|snowflake|bigquery|redshift|warehouse|jdbc|odbc)\b/i;

/**
 * Derive the deployment's real capabilities from its registered tools.
 * A tool counts only when it has a real executor; anything else (`mock`, or a
 * tool that still needs configuration) is not a capability yet.
 */
export function capabilitySnapshotFromTools(
  tools: ToolDescriptor[],
  options: { liveLlm?: boolean } = {},
): CapabilitySnapshot {
  // "Usable" is the ONE definition of a capability being present for real: a
  // real executor (never `mock`) on a tool the registry has not disabled.
  const real = (tool: ToolDescriptor) => tool.executable === true && tool.enabled !== false;
  const executorIs = (tool: ToolDescriptor, executor: string) =>
    (tool.executor ?? "") === executor;

  /**
   * Does this row CLAIM to provide the capability? Deliberately looser than
   * `real`: it also matches the tool by name, so a legacy/stale built-in row
   * (right name, no executor yet) is recognised as "present but not usable"
   * instead of being invisible.
   */
  const provides = (tool: ToolDescriptor, id: CapabilityId): boolean => {
    const name = `${tool.name} ${tool.category ?? ""}`;
    switch (id) {
      case "web_research":
        return executorIs(tool, "web_search") || /search/i.test(name);
      case "http_api":
        return executorIs(tool, "http") || /\bhttp\b|\bapi\b/i.test(name);
      case "scheduler":
        return executorIs(tool, "scheduler") || /schedul/i.test(name);
      case "notification":
        return executorIs(tool, "notify") || /email|notif/i.test(name);
      case "database":
        return DATABASE_HINTS.test(`${tool.name} ${tool.category ?? ""} ${tool.description ?? ""}`);
      default:
        return false;
    }
  };

  const capabilityIs = (id: CapabilityId) =>
    tools.some((tool) => real(tool) && provides(tool, id));
  const capabilityExistsButIsUnusable = (id: CapabilityId) =>
    !capabilityIs(id) && tools.some((tool) => provides(tool, id));

  const webResearch = capabilityIs("web_research");
  const httpApi = capabilityIs("http_api");
  const scheduler = capabilityIs("scheduler");
  const notification = capabilityIs("notification");
  const database = capabilityIs("database");

  const available: CapabilityId[] = ["llm"];
  if (webResearch) available.push("web_research");
  if (httpApi) available.push("http_api");
  if (scheduler) available.push("scheduler");
  if (notification) available.push("notification");
  if (database) available.push("database");

  const unavailable: CapabilityId[] = (
    ["web_research", "http_api", "scheduler", "notification", "database"] as CapabilityId[]
  ).filter((id) => capabilityExistsButIsUnusable(id));

  return {
    liveLlm: options.liveLlm === true,
    webResearch,
    httpApi,
    scheduler,
    notification,
    database,
    localRuntime: false,
    physicalWorld: false,
    available,
    unavailable,
  };
}

// ── Intent detection (deterministic) ─────────────────────────────────────────

/** Asking to be TOLD something — an information task, not an action. */
const INFORMATION_FRAMING = [
  /\btell me how\b/i,
  /\bhow (?:do|can|should|would|could) (?:i|we|you)\b/i,
  /\bhow to\b/i,
  /\bexplain\b/i,
  /\bexplanation\b/i,
  /\bdescribe (?:how|what|the)\b/i,
  /\bwhat (?:is|are|does|would|should)\b/i,
  /\bwhy (?:is|are|does|do|did)\b/i,
  /\bguide me\b/i,
  /\bwalk me through\b/i,
  /\bteach me\b/i,
  /\binstructions? (?:for|to|on)\b/i,
  /\bsteps? (?:for|to)\b/i,
  /\bexplain (?:me )?how\b/i,
  /\brecipes?\b/i,
];

/** Asking for TEXT (code/SQL/script) instead of an ACTION on a system. */
const CODE_GENERATION_FRAMING = [
  /\bwrite (?:me )?(?:a|an|the)?\s*(?:powershell|bash|shell|zsh|python|javascript|typescript|java|sql|script|scripts|code|function|program|query|regex|playbook|snippet)\b/i,
  /\b(?:generate|draft|create|produce|provide|give me)\s+(?:a|an|the|me a)?\s*(?:powershell|bash|shell|python|javascript|typescript|java|sql|script|code|function|program|query|regex|snippet)\b/i,
  /\b(?:script|code|query|function|program|regex|sql)\s+(?:that|which|to)\b/i,
  /\bexample (?:of )?(?:a )?(?:script|code|query|sql|regex|function)\b/i,
];

/** Physical-world actions no software agent in this deployment can perform. */
const PHYSICAL_ACTION = [
  /\b(?:cook|bake|brew|fry|boil|roast|grill|pour|serve)\b/i,
  /\b(?:vacuum|mop|mow|scrub|dust)\b[^.]{0,30}\b(?:house|home|floor|lawn|kitchen|room)\b/i,
  /\b(?:feed|walk|bathe)\b[^.]{0,20}\b(?:dog|cat|pet|baby|child)\b/i,
  /\bwater (?:my|the) (?:plants|garden|lawn)\b/i,
  /\b(?:drive|fly|ride)\b[^.]{0,30}\b(?:me|us|to|home|office|airport|store)\b/i,
  /\b(?:deliver|bring|carry|hand|fetch|pick up|drop off)\b[^.]{0,40}\b(?:table|door|desk|house|home|office|room|package|parcel|groceries|mail|letter)\b/i,
  /\b(?:print|mail|sign|stamp|fax)\b[^.]{0,30}\b(?:letter|contract|document|envelope|paper|package)\b/i,
  /\b(?:take out) the (?:trash|garbage|recycling)\b/i,
  /\b(?:plug in|unplug|turn on|turn off|switch on|switch off)\b[^.]{0,30}\b(?:light|oven|coffee|ac|heater|machine|printer|device|tv)\b/i,
  /\bphysically\b/i,
  /\bgo to the (?:store|shop|bank|office)\b/i,
  /\bbuy (?:me )?(?:milk|bread|groceries|coffee)\b/i,
];

/** Acting on the user's OWN machine/OS/files — needs a local runtime. */
const LOCAL_SYSTEM_ACTION = [
  /\bmy (?:pc|computer|laptop|desktop|machine|workstation|mac|imac|windows)\b/i,
  /\b(?:local|on-?prem(?:ise)?) (?:machine|server|computer)\b/i,
  /\bwindows registry\b/i,
  /\bregedit\b/i,
  /\bregistry (?:editor|keys?|hives?)\b/i,
  /\bmy (?:local )?(?:files?|folders?|filesystem|hard drive|disk|desktop files)\b/i,
  /\bmy (?:printer|router|phone|device|scanner)\b/i,
  /\bmy (?:outlook|excel|word|chrome|browser)\b/i,
  /\bssh into (?:my|the local)\b/i,
  /\b(?:c:|d:)\\\\/i,
  /\bon my (?:windows|mac|linux|pc|machine|computer|laptop)\b/i,
];

/** Reading/writing a database or data store. */
const DATABASE_ACTION = [
  /\bmy (?:database|db|data ?warehouse|data ?store|data ?lake)\b/i,
  /\bthe (?:database|db)\b/i,
  /\b(?:postgres|postgresql|mysql|mariadb|mongodb|mssql|sql ?server|oracle|snowflake|bigquery|redshift)\b/i,
  /\b(?:sql|jdbc|odbc) (?:query|queries|table|database|db)\b/i,
  /\bquery (?:my|the) (?:database|db|warehouse)\b/i,
  /\b(?:select|insert|update|delete)\b[^.]{0,40}\bfrom\b/i,
];

/** Explicitly sending a message to a human (needs a notification channel). */
const NOTIFICATION_ACTION = [
  /\bsend (?:an? )?(?:email|e-mail|message|slack|notification)\b/i,
  /\bemail (?:me|the|my|him|her|them)\b/i,
  /\bnotify (?:me|the|my|him|her|them)\b/i,
  /\balert (?:me|the|my|him|her|them)\b/i,
];

function matches(patterns: RegExp[], text: string): boolean {
  return patterns.some((pattern) => pattern.test(text));
}

interface IntentDecision {
  kind: ArchitectIntentKind;
  description: string;
  /** Capabilities the request needs to be executed for real. */
  required: CapabilityId[];
}

/**
 * Decide what the request IS. The order encodes the distinctions the product
 * must not blur:
 *   • "tell me how to cook" (information) ≠ "cook" (physical)
 *   • "write a script that checks the registry" (code) ≠ "check my registry"
 *   • "search HTTP APIs" (digital) ≠ "search my database" (data access)
 */
export function detectArchitectIntent(request: string): IntentDecision {
  const text = String(request ?? "");

  // An explicit "how do I / explain" request is an information task even when
  // its subject is physical or local ("tell me how to cook" ≠ "cook").
  if (matches(INFORMATION_FRAMING, text)) {
    return {
      kind: "information",
      description: "Answer/explain — an information task the LLM can handle directly.",
      required: ["llm"],
    };
  }
  // Asking for code is a text task, even when the code targets a local system
  // ("write a script that checks the registry" ≠ "check my registry").
  if (matches(CODE_GENERATION_FRAMING, text)) {
    return {
      kind: "code_generation",
      description:
        "Generate code/instructions (text output). This is a coding task, not an action performed on a system.",
      required: ["llm"],
    };
  }
  if (matches(PHYSICAL_ACTION, text)) {
    return {
      kind: "physical_world",
      description: "Perform a physical action in the real world.",
      required: ["physical_world"],
    };
  }
  if (matches(LOCAL_SYSTEM_ACTION, text)) {
    return {
      kind: "local_system_action",
      description: "Act on the user's own machine, operating system or files.",
      required: ["local_runtime"],
    };
  }
  if (matches(DATABASE_ACTION, text)) {
    return {
      kind: "data_access",
      description: "Read or query a database/data store.",
      required: ["database"],
    };
  }
  if (matches(NOTIFICATION_ACTION, text)) {
    return {
      kind: "notification",
      description: "Send a message/notification to a human.",
      required: ["notification"],
    };
  }
  return {
    kind: "digital_action",
    description:
      "Digital task (research, API calls, monitoring, reporting) inside the execution model.",
    required: [],
  };
}

// ── The gate ─────────────────────────────────────────────────────────────────

/** Fill in the derived `executable` flag for every classification branch. */
function missing(result: Omit<FeasibilityResult, "executable">): FeasibilityResult {
  return { ...result, executable: result.classification === "EXECUTABLE" };
}

/**
 * Decide whether this deployment can build (and run) an agent for `request`.
 * Never guesses, never substitutes: an unsupported request is reported with the
 * capability it needs and why it is unavailable.
 */
export function analyzeFeasibility(
  request: string,
  capabilities: CapabilitySnapshot,
): FeasibilityResult {
  const text = String(request ?? "").trim();
  const intent = detectArchitectIntent(text);
  const available = capabilities.available;

  const base = {
    request: String(request ?? ""),
    intent: { kind: intent.kind, description: intent.description },
    availableCapabilities: available,
    substitutedCapabilities: [] as CapabilityId[],
    intentPreserved: true as const,
  };

  if (intent.kind === "information" || intent.kind === "code_generation") {
    return missing({
      ...base,
      classification: "EXECUTABLE",
      requiredCapabilities: ["llm"],
      missingCapabilities: [],
      reason:
        intent.kind === "information"
          ? "This is an information task: the agent answers it directly, so no external capability is required."
          : "This is a coding/information task: the agent produces the code as text instead of acting on a system, so no local capability is required.",
    });
  }

  if (intent.kind === "physical_world") {
    return missing({
      ...base,
      classification: "NOT_AN_AGENT_TASK",
      requiredCapabilities: ["physical_world"],
      missingCapabilities: ["physical_world"],
      reason:
        "This asks for a physical action in the real world (cooking, carrying, driving, printing or signing something). AgentAIer runs software agents: it cannot touch, move or operate physical objects.",
      nextStep:
        "Restate the request as a digital task (for example: plan the recipe, or track something online), or run it outside AgentAIer.",
    });
  }

  if (intent.kind === "local_system_action") {
    return missing({
      ...base,
      classification: "REQUIRES_CAPABILITY",
      requiredCapabilities: ["local_runtime"],
      missingCapabilities: ["local_runtime"],
      reason:
        "This requires access to your own machine (operating system, registry, files or installed applications). This deployment has no local/Windows runtime agent, so the action cannot be executed from here.",
      nextStep:
        "Install a local runner for the target machine, or ask for code/instructions instead (for example: \"write a script that checks the Windows Registry\").",
    });
  }

  if (intent.kind === "data_access") {
    if (capabilities.database) {
      return missing({
        ...base,
        classification: "EXECUTABLE",
        requiredCapabilities: ["database"],
        missingCapabilities: [],
        reason:
          "A database capability is configured in this deployment, so the data task can be built with the existing database tool.",
      });
    }
    return missing({
      ...base,
      classification: "REQUIRES_CONFIGURATION",
      requiredCapabilities: capabilities.scheduler
        ? ["database", "scheduler"]
        : ["database"],
      missingCapabilities: ["database"],
      reason:
        "The task itself is supported, but this deployment has no database/data-store connector configured. The database requirement is NOT replaced by web search or an HTTP call." +
        (capabilities.unavailable.includes("database")
          ? presentButUnavailableNote("database")
          : ""),
      nextStep:
        "Configure a database connector (host, credentials and query) for this deployment, then build the agent against it.",
    });
  }

  if (intent.kind === "notification") {
    if (capabilities.notification) {
      return missing({
        ...base,
        classification: "EXECUTABLE",
        requiredCapabilities: ["notification"],
        missingCapabilities: [],
        reason: "A notification channel is configured, so the message can really be delivered.",
      });
    }
    return missing({
      ...base,
      classification: "REQUIRES_CONFIGURATION",
      requiredCapabilities: ["notification"],
      missingCapabilities: ["notification"],
      reason:
        "Sending real messages needs a configured notification channel. Without one, the run would only pretend to deliver it, so the agent is not built yet." +
        (capabilities.unavailable.includes("notification")
          ? presentButUnavailableNote("notification")
          : ""),
      nextStep:
        "Configure the notification webhook (Settings → approvals) or use an allowlisted HTTP/email API tool, then rebuild the agent.",
    });
  }

  // Digital action: needs at least one real channel to reach the outside world.
  const required: CapabilityId[] = [];
  if (capabilities.webResearch) required.push("web_research");
  if (capabilities.httpApi) required.push("http_api");
  if (required.length === 0) {
    // Distinguish the two reasons a channel is unusable, because only one of
    // them is a missing capability:
    //   A. the deployment genuinely has no such tool…
    //   B. …or it HAS the tool row but the row is stale/disabled/not executable
    //      (in which case reconciliation or configuration fixes it).
    const presentButUnavailable = (["http_api", "web_research"] as CapabilityId[]).filter(
      (id) => capabilities.unavailable.includes(id),
    );
    if (presentButUnavailable.length > 0) {
      return missing({
        ...base,
        classification: "REQUIRES_CAPABILITY",
        requiredCapabilities: [...presentButUnavailable],
        missingCapabilities: [...presentButUnavailable],
        reason: CAPABILITY_PRESENT_BUT_UNAVAILABLE,
        nextStep:
          "Re-enable (or reconcile) the HTTP API / Web Search tool in the tool registry, then retry.",
      });
    }
    return missing({
      ...base,
      classification: "REQUIRES_CAPABILITY",
      requiredCapabilities: ["http_api"],
      missingCapabilities: ["http_api"],
      reason:
        "This deployment has no outbound tool (HTTP API / web research) enabled, so the agent would have nothing to act with.",
      nextStep: "Enable the HTTP API or Web Search tool in the registry, then retry.",
    });
  }
  return missing({
    ...base,
    classification: "EXECUTABLE",
    requiredCapabilities: required,
    missingCapabilities: [],
    reason:
      "The required capabilities are available in this deployment, so a real AgentSpecification can be generated for exactly this request.",
  });
}

/** One-line summary used by the UI and the reports. */
export function describeFeasibility(result: FeasibilityResult): string {
  const capability =
    result.missingCapabilities.length > 0
      ? ` Missing: ${result.missingCapabilities.join(", ")}.`
      : "";
  return `${result.classification}: ${result.reason}${capability}`;
}
