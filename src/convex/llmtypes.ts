/**
 * Wire types shared by the LLM provider layer and the runtime.
 *
 * `ChatMessage` mirrors the OpenAI Chat Completions message contract, including
 * the tool-call fields the real API validates:
 *   • an assistant turn that requested tools carries `tool_calls`;
 *   • each `role: "tool"` reply carries the matching `tool_call_id`.
 * See `../lib/agent/toolMessages.ts` for the builders and the validator.
 */

export interface ChatToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    /** JSON-encoded arguments, exactly as the OpenAI API expects them. */
    arguments: string;
  };
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  /** `null` is valid for an assistant turn that only requested tools. */
  content: string | null;
  name?: string;
  tool_call_id?: string;
  tool_calls?: ChatToolCall[];
}

/** A tool exposed to the model through the native function-calling API. */
export interface LLMToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
    /**
     * OpenAI strict structured tool calling: the arguments MUST match `parameters`
     * exactly. Only ever set for the real OpenAI provider, and only for a schema
     * that can satisfy strict mode (see lib/agent/toolSchema.ts).
     */
    strict?: boolean;
  };
}

export interface LLMResponse {
  content: string;
  /** Native function calls the provider returned (empty when it used JSON). */
  toolCalls: ChatToolCall[];
  tokenUsage: { prompt: number; completion: number; total: number };
}
