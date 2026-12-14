// ── AgentAIer engine: structured errors ──────────────────────────────────────
// Every layer throws `CODE:message` (e.g. `LLM_AUTH:Your API key is invalid…`).
// The UI maps the code to a localized title plus a next action, and shows the
// message as-is. Technical detail stays in the message digest: no stack traces
// and never credentials.
//
// Classification is wrapper-tolerant on purpose: Convex wraps action failures
// ("[CONVEX A(...)] [Request ID: …] Server Error / Uncaught Error: CODE:…"), so
// looking only at the start of the string misclassified every engine error as
// an LLM/network problem. A known code found ANYWHERE wins over heuristics.

import {
  API_KEY_FORMAT_MESSAGE,
  isHeaderValidationError,
} from "./normalizeApiKey";

export const AGENT_ERROR_CODES = [
  // authorization / ownership
  "AUTH_REQUIRED",
  "NOT_FOUND",
  // LLM provider
  "LLM_AUTH",
  "LLM_NOT_CONFIGURED",
  "LLM_RATE_LIMIT",
  "LLM_TIMEOUT",
  "LLM_NETWORK",
  "LLM_SERVER_ERROR",
  "LLM_BAD_RESPONSE",
  // The credential cannot be sent as an HTTP header value (copy/paste
  // formatting, or a character that is not printable ASCII). Never carries the
  // key, the header or the raw HTTP-client exception.
  "LLM_KEY_INVALID_FORMAT",
  // specification / compilation
  "SPEC_INVALID",
  // tools (dependency resolution + execution)
  "TOOL_NOT_FOUND",
  "TOOL_NOT_ENABLED",
  "TOOL_NOT_CONFIGURED",
  "TOOL_NOT_AUTHORIZED",
  "TOOL_NOT_EXECUTABLE",
  "TOOL_FAILED",
  "TOOL_TIMEOUT",
  "TOOL_EXECUTION_FAILED",
  // execution lifecycle
  "EXECUTION_TIMEOUT",
  "EXECUTION_CANCELLED",
  "EXECUTION_ERROR",
  "MAX_ITERATIONS",
  "INPUT_REQUIRED",
  // human in the loop
  "APPROVAL_REQUIRED",
  "APPROVAL_REJECTED",
  // knowledge
  "KNOWLEDGE_ERROR",
] as const;

export type AgentErrorCode = (typeof AGENT_ERROR_CODES)[number];

export interface AgentError {
  code: AgentErrorCode;
  /** Localized-by-UI i18n key */
  key: string;
  /** Human-readable detail (already safe to display) */
  message: string;
  /** Optional UI action the user can take next */
  action?: "open-ai-settings" | "configure-tool" | "retry" | "approve" | "none";
  /** Extra structured data (toolId, missing fields, …) */
  details?: Record<string, unknown>;
}

const CODE_PREFIX = /^([A-Z][A-Z_]{2,})\s*:\s*([\s\S]*)$/;
/** Same shape, but searched anywhere in the text (Convex wrappers included). */
const CODE_ANYWHERE = /([A-Z][A-Z_]{3,})\s*:/g;

/**
 * Fallback classification for raw provider errors that carry no code.
 * Deliberately narrow: a generic "Server Error" transport wrapper must never be
 * reported as an LLM failure when the real problem is the agent specification.
 */
const HEURISTICS: Array<{ re: RegExp; code: AgentErrorCode }> = [
  { re: /\b(tool|strumento)\b[^\n]*\b(disabled|not enabled|disabilitato)\b/i, code: "TOOL_NOT_ENABLED" },
  { re: /not part of this agent's configuration|not authorized/i, code: "TOOL_NOT_AUTHORIZED" },
  { re: /agent configuration is invalid|specification is missing|spec(ification)? invalid/i, code: "SPEC_INVALID" },
  { re: /\b401\b|\b403\b|invalid[_ ]api[_ ]key|incorrect api key|unauthorized/i, code: "LLM_AUTH" },
  { re: /429|rate.?limit/i, code: "LLM_RATE_LIMIT" },
  { re: /ECONNREFUSED|ENOTFOUND|ECONNRESET|fetch failed|socket hang up|network error/i, code: "LLM_NETWORK" },
  { re: /abort|timed out|timeout/i, code: "LLM_TIMEOUT" },
  { re: /not configured|LLM_API_KEY/i, code: "LLM_NOT_CONFIGURED" },
  // Provider-side 5xx only: needs provider context, never the bare wrapper text.
  { re: /\b(openai|anthropic|gemini|mistral|provider)\b[^\n]*\b5\d\d\b|\b5\d\d\b[^\n]*\b(openai|provider)\b|bad gateway/i, code: "LLM_SERVER_ERROR" },
];

export function isAgentErrorCode(value: string): value is AgentErrorCode {
  return (AGENT_ERROR_CODES as readonly string[]).includes(value);
}

/** The UI action suggested for a code (settings shortcut, tool config, …). */
export function actionForCode(code: AgentErrorCode): AgentError["action"] {
  switch (code) {
    case "LLM_AUTH":
    case "LLM_NOT_CONFIGURED":
    case "LLM_RATE_LIMIT":
    case "LLM_KEY_INVALID_FORMAT":
      return "open-ai-settings";
    case "TOOL_NOT_FOUND":
    case "TOOL_NOT_ENABLED":
    case "TOOL_NOT_CONFIGURED":
    case "TOOL_NOT_AUTHORIZED":
    case "TOOL_NOT_EXECUTABLE":
      return "configure-tool";
    case "LLM_TIMEOUT":
    case "LLM_NETWORK":
    case "LLM_SERVER_ERROR":
    case "TOOL_FAILED":
    case "TOOL_TIMEOUT":
    case "TOOL_EXECUTION_FAILED":
    case "EXECUTION_TIMEOUT":
      return "retry";
    case "APPROVAL_REQUIRED":
      return "approve";
    default:
      return "none";
  }
}

/**
 * Split a raw error into an explicit code plus a display message.
 * `CODE:message` is preferred (also when a runtime wrapper precedes it);
 * otherwise a narrow heuristic classification is used.
 */
export function parseErrorChain(err: unknown): { code: AgentErrorCode; message: string } {
  const raw = (err instanceof Error ? err.message : String(err ?? "Unknown error")) || "Unknown error";

  // 1. Canonical `CODE:message`.
  const direct = raw.match(CODE_PREFIX);
  if (direct && isAgentErrorCode(direct[1])) {
    return { code: direct[1], message: direct[2].trim() || direct[1] };
  }

  // 2. A known code wrapped by the transport layer (Convex request envelope),
  //    or embedded in a multi-line engine message.
  CODE_ANYWHERE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CODE_ANYWHERE.exec(raw)) !== null) {
    if (!isAgentErrorCode(match[1])) continue;
    const rest = raw.slice(match.index + match[0].length).trim();
    const firstLine = rest.split("\n")[0]?.trim() ?? "";
    return { code: match[1], message: firstLine || match[1] };
  }

  // 3. A raw header-validation failure IS the credential-format problem: it is
  //    reported with the safe, value-free message instead of the HTTP client's
  //    own text (which names the Authorization header and the offending char).
  if (isHeaderValidationError(raw)) {
    return { code: "LLM_KEY_INVALID_FORMAT", message: API_KEY_FORMAT_MESSAGE };
  }

  // 4. Narrow heuristics for unlabelled provider/tool failures.
  for (const { re, code } of HEURISTICS) {
    if (re.test(raw)) return { code, message: raw };
  }
  return { code: "EXECUTION_ERROR", message: raw };
}

/** Normalized error object for the UI. Never exposes a stack trace. */
export function agentError(err: unknown): AgentError {
  const { code, message } = parseErrorChain(err);
  return {
    code,
    key: `errors.${code}`,
    message,
    action: actionForCode(code),
  };
}
