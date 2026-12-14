// ── AgentAIer: agent route guards (shared UI + tests) ────────────────────────
//
// `/agent/:id` and `/agent/:id/test` accept an arbitrary URL segment. A
// malformed segment must never be handed to a Convex query (the argument
// validator would throw and the whole route would enter the root error
// boundary), and a deleted/missing agent must render a controlled state.
//
// This module is pure so the classification is unit-testable without a browser.

/**
 * A Convex document id is 32 lowercase base32 characters. Anything else cannot
 * be a valid agent id, so it is rejected BEFORE a query is issued.
 */
const AGENT_ID_PATTERN = /^[a-z0-9]{32}$/;

/** True when the URL segment could be a Convex document id at all. */
export function isAgentIdLike(id: string | null | undefined): boolean {
  return typeof id === "string" && AGENT_ID_PATTERN.test(id);
}

/**
 * Why an agent route could not be served. The route renders a controlled state
 * per kind instead of the root error boundary; a real server error is never
 * hidden (it is reported as `SERVER_ERROR` with the message preserved).
 */
export type AgentRouteErrorKind =
  | "NOT_FOUND"
  | "VALIDATION_ERROR"
  | "AUTHORIZATION_ERROR"
  | "SERVER_ERROR";

/** Classify a backend error message into the route's controlled state. */
export function classifyAgentRouteError(message: string | null | undefined): AgentRouteErrorKind {
  const text = String(message ?? "");
  if (/AUTH_REQUIRED|NOT_AUTHENTICATED|UNAUTHENTICATED|Sign in/i.test(text)) {
    return "AUTHORIZATION_ERROR";
  }
  if (/NOT_FOUND/i.test(text)) return "NOT_FOUND";
  if (/VALIDATION_ERROR|ArgumentValidationError|invalid id|is not a valid/i.test(text)) {
    return "VALIDATION_ERROR";
  }
  return "SERVER_ERROR";
}

/** Human-facing copy for each controlled state. */
export function agentRouteErrorMessage(kind: AgentRouteErrorKind): {
  title: string;
  description: string;
} {
  switch (kind) {
    case "NOT_FOUND":
      return {
        title: "Agent not found",
        description:
          "This agent no longer exists — it may have been deleted in another tab, or the link is out of date.",
      };
    case "VALIDATION_ERROR":
      return {
        title: "Invalid agent link",
        description: "This link does not contain a valid agent id. Open the agent from your dashboard.",
      };
    case "AUTHORIZATION_ERROR":
      return {
        title: "Sign in required",
        description: "Sign in with the account that owns this agent to open it.",
      };
    default:
      return {
        title: "Could not load this agent",
        description: "The agent could not be loaded because of a server error. Please try again.",
      };
  }
}
