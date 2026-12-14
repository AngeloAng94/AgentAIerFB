// ── AgentAIer engine: OpenAI-compatible tool-call message contract ───────────
//
// The runtime is a REAL agent loop: the model asks for a tool, the runtime
// executes it through the permission/approval/executor path, and the result is
// handed BACK to the model as an observation before the next decision.
//
// That exchange has an exact wire contract on the OpenAI Chat Completions API,
// and getting it wrong is not cosmetic — the API rejects the whole request:
//
//   • a `role: "tool"` message is ONLY valid as the response to a preceding
//     assistant message that declares a matching `tool_calls[].id`;
//   • every `tool_calls[]` entry of an assistant message MUST be answered by
//     exactly one `role: "tool"` message carrying that `tool_call_id` — and that
//     reply must come BEFORE the next assistant message.
//
// (The error is literally: "Invalid parameter: messages with role 'tool' must be
// a response to a preceding message with 'tool_calls'.")
//
// This module is the ONLY place that builds or validates that exchange, so both
// the live provider path and the deterministic regression tests speak about the
// same shape instead of each inventing one.

import type { ChatMessage, ChatToolCall } from "../../convex/llmtypes";

export type { ChatMessage, ChatToolCall };

/** A tool call the model asked for, resolved by the runtime before execution. */
export interface RequestedToolCall {
  /** Stable id used to bind the observation back to its request. */
  id: string;
  /** Tool id as declared in the agent's compiled configuration. */
  toolId: string;
  /** Arguments the model supplied (already parsed, never a raw string). */
  input: unknown;
}

/** Deterministic, unique-enough tool-call id (no crypto needed). */
let toolCallSeq = 0;
export function newToolCallId(toolId: string): string {
  toolCallSeq += 1;
  const safe = toolId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 40) || "tool";
  return `call_${safe}_${Date.now().toString(36)}_${toolCallSeq.toString(36)}`;
}

/**
 * The assistant turn that REQUESTED tools.
 *
 * `content` keeps the model's raw answer so an OpenAI-compatible provider that
 * never learned function calling still sees the JSON protocol it was asked for;
 * `tool_calls` is what makes the exchange structurally valid for the real API.
 */
export function assistantToolCallMessage(
  rawContent: string,
  calls: RequestedToolCall[],
): ChatMessage {
  return {
    role: "assistant",
    content: rawContent === "" ? null : rawContent,
    tool_calls: calls.map((call) => ({
      id: call.id,
      type: "function" as const,
      function: {
        name: call.toolId,
        arguments: JSON.stringify(call.input ?? {}),
      },
    })),
  };
}

/**
 * The observation handed back to the model for ONE tool call.
 * Always carries the `tool_call_id` of the request it answers.
 */
export function toolResultMessage(call: RequestedToolCall, observation: string): ChatMessage {
  return {
    role: "tool",
    tool_call_id: call.id,
    name: call.toolId,
    content: observation,
  };
}

/** Build the whole exchange (assistant request + one reply per call). */
export function toolExchangeMessages(
  rawContent: string,
  results: Array<{ call: RequestedToolCall; observation: string }>,
): ChatMessage[] {
  if (results.length === 0) return [];
  return [
    assistantToolCallMessage(
      rawContent,
      results.map((r) => r.call),
    ),
    ...results.map((r) => toolResultMessage(r.call, r.observation)),
  ];
}

/**
 * Structural validation of a whole conversation against the OpenAI contract.
 *
 * Used by the regression suite to REJECT the old invalid shape (a `role: "tool"`
 * message with no `tool_call_id`, or one whose id was never requested), and by
 * the runtime as a last-resort assertion before a live provider call.
 */
export interface ContractProblem {
  index: number;
  problem: string;
}

export function validateToolMessageContract(messages: ChatMessage[]): ContractProblem[] {
  const problems: ContractProblem[] = [];
  /** Tool-call ids declared by the most recent assistant message and not yet answered. */
  let outstanding: string[] = [];

  messages.forEach((message, index) => {
    const role = String(message.role);

    if (role === "assistant") {
      if (outstanding.length > 0) {
        // The API refuses a new assistant turn while a tool call is unanswered.
        problems.push({
          index,
          problem: `assistant turn started while tool call(s) ${outstanding.join(", ")} were still unanswered`,
        });
      }
      outstanding = (message.tool_calls ?? []).map((call) => String(call.id));
      return;
    }

    if (role === "tool") {
      const id = String(message.tool_call_id ?? "");
      if (id === "") {
        problems.push({
          index,
          problem: "role \"tool\" message has no tool_call_id",
        });
        return;
      }
      const position = outstanding.indexOf(id);
      if (position === -1) {
        problems.push({
          index,
          problem: `role "tool" message answers tool_call_id "${id}" which no preceding assistant message requested`,
        });
        return;
      }
      outstanding.splice(position, 1);
      return;
    }

    // system / user turns may only appear while the exchange is settled.
    if (outstanding.length > 0) {
      problems.push({
        index,
        problem: `role "${role}" message appeared while tool call(s) ${outstanding.join(", ")} were still unanswered`,
      });
    }
  });

  if (outstanding.length > 0) {
    problems.push({
      index: messages.length - 1,
      problem: `tool call(s) ${outstanding.join(", ")} were never answered`,
    });
  }

  return problems;
}

/** True when the conversation is a valid OpenAI tool-call exchange. */
export function isValidToolMessageContract(messages: ChatMessage[]): boolean {
  return validateToolMessageContract(messages).length === 0;
}

/**
 * Normalise a legacy/free-form conversation so a live request is never rejected
 * for a structural reason: any `role: "tool"` message that lacks a matching
 * request is folded into a `user` turn, which every provider accepts.
 *
 * This is a defensive repair for persisted conversations from older versions —
 * the runtime itself always builds the exchange through the helpers above.
 */
export function repairToolMessageContract(messages: ChatMessage[]): ChatMessage[] {
  if (isValidToolMessageContract(messages)) return messages;

  const repaired: ChatMessage[] = [];
  let outstanding: string[] = [];

  for (const message of messages) {
    const role = String(message.role);

    if (role === "assistant") {
      outstanding = (message.tool_calls ?? []).map((call) => String(call.id));
      repaired.push(message);
      continue;
    }

    if (role === "tool") {
      const id = String(message.tool_call_id ?? "");
      if (id !== "" && outstanding.includes(id)) {
        outstanding = outstanding.filter((open) => open !== id);
        repaired.push(message);
        continue;
      }
      // Orphan observation: carry it as a user turn instead of an invalid tool
      // turn, so the information is not lost and the request stays valid.
      repaired.push({
        role: "user",
        content: `Tool observation:\n${String(message.content ?? "")}`,
      });
      continue;
    }

    repaired.push(message);
  }

  // A request that was never answered is closed with an explicit empty reply.
  if (outstanding.length > 0) {
    for (const id of outstanding) {
      repaired.push({
        role: "tool",
        tool_call_id: id,
        content: "No observation was recorded for this call.",
      });
    }
  }

  return repaired;
}
