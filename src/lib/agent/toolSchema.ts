// ── AgentAIer engine: native tool-call schema contract ───────────────────────
//
// One place decides WHAT a tool's native function definition looks like and
// WHETHER a model-supplied argument object may reach an executor.
//
// Two real Live-run failures motivate this module:
//
//   1. A model called `web_search` with EMPTY arguments (`{}`) and repeated the
//      call. The executor refused it, but the refusal reached the model as
//      "the tool produced no observation" — no reason, no way to correct the
//      call. The contract below turns that into a structured, actionable
//      observation built from the tool's OWN required-argument schema.
//   2. Nothing asked the provider for strict structured tool calling, so at the
//      protocol level the model was never told that `query` is mandatory.
//
// The helpers are pure (no Node/browser APIs, no side effects): the provider
// layer uses them to build the request, the runtime uses them to validate the
// arguments it is about to execute. Neither hardcodes a specific tool or a
// specific query — everything is derived from the registry's `inputSchema`.

import type { LLMToolDefinition } from "../../convex/llmtypes";

type JsonSchema = Record<string, unknown>;

/** A plain JSON object (never an array, never null). */
function asSchema(value: unknown): JsonSchema | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonSchema)
    : null;
}

/** Property names declared by a JSON Schema object (empty when none). */
export function declaredProperties(schema: unknown): string[] {
  const properties = asSchema(asSchema(schema)?.properties);
  return properties ? Object.keys(properties) : [];
}

/** Names listed in a JSON Schema `required` array (empty when none). */
export function requiredArgumentNames(schema: unknown): string[] {
  const required = asSchema(schema)?.required;
  if (!Array.isArray(required)) return [];
  return required.filter((name): name is string => typeof name === "string" && name.trim() !== "");
}

/**
 * True when a required argument carries no usable value.
 *
 * `{}` is the exact failure this guards: every required name is `undefined`.
 * An empty or whitespace-only string is equally unusable — a search with
 * `query: ""` cannot be executed any more than a missing one can.
 */
export function isMissingArgument(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === "string") return value.trim() === "";
  return false;
}

/**
 * Required argument names the supplied input does not provide.
 * Input that is not an object can never satisfy a required property, so every
 * required name is reported as missing.
 */
export function missingRequiredArguments(schema: unknown, input: unknown): string[] {
  const required = requiredArgumentNames(schema);
  if (required.length === 0) return [];
  const args = asSchema(input) ?? {};
  return required.filter((name) => isMissingArgument(args[name]));
}

export interface ToolArgumentViolation {
  /** Stable code the runtime/trace can key on. */
  code: "TOOL_ARGUMENTS_INVALID";
  /** Required names that were absent or empty. */
  missing: string[];
  /** Structured, actionable text: what is missing AND how to fix the call. */
  message: string;
}

/** `{"query":"<description-or-name>"}` — an example keyed off the real schema. */
function exampleArgument(schema: unknown, name: string): string {
  const properties = asSchema(asSchema(schema)?.properties);
  const property = asSchema(properties?.[name]);
  const description = typeof property?.description === "string" ? property.description : "";
  const hint = description || name;
  return JSON.stringify({ [name]: `<${hint}>` });
}

/**
 * Validate a model-supplied argument object against a tool's required-argument
 * schema. `null` means the call may proceed; otherwise the call MUST NOT reach
 * an executor and the returned message is what the model is told.
 *
 * The message is deliberately self-correcting: it names the tool, the missing
 * argument(s), the full expected shape, an example, and states explicitly that
 * repeating the call with empty arguments is not acceptable.
 */
export function toolArgumentViolation(
  toolName: string,
  schema: unknown,
  input: unknown,
): ToolArgumentViolation | null {
  const missing = missingRequiredArguments(schema, input);
  if (missing.length === 0) return null;

  const required = requiredArgumentNames(schema);
  const properties = declaredProperties(schema);
  const shape = (properties.length > 0 ? properties : required).join(", ");
  const examples = missing
    .slice(0, 3)
    .map((name) => exampleArgument(schema, name))
    .join(" ");
  return {
    code: "TOOL_ARGUMENTS_INVALID",
    missing,
    message:
      `TOOL_ARGUMENTS_INVALID: the call to "${toolName}" was rejected — required argument(s) missing or empty: ${missing.join(", ")}. ` +
      `Required argument(s): ${required.join(", ")}. ` +
      `Do not repeat the call with empty arguments: call the tool again with real values. ` +
      `Expected arguments: { ${shape} }.` +
      (examples ? ` Example: ${examples}` : ""),
  };
}

/**
 * True when a schema can be sent UNCHANGED with OpenAI's strict structured tool
 * calling. Strict mode requires `additionalProperties: false` and EVERY declared
 * property to be listed in `required`, so a tool with genuinely optional
 * arguments (the HTTP tool's `headers`/`body`, for instance) is reported as
 * unsupported instead of being silently rewritten into a schema that demands
 * them.
 */
export function strictToolCallingSupported(schema: unknown): boolean {
  const object = asSchema(schema);
  if (!object || object.type !== "object") return false;
  if (object.additionalProperties !== undefined && object.additionalProperties !== false) return false;
  const properties = asSchema(object.properties);
  if (!properties) return false;
  const required = requiredArgumentNames(object);
  for (const [name, value] of Object.entries(properties)) {
    if (!required.includes(name)) return false;
    const child = asSchema(value);
    if (child?.type === "object" && !strictToolCallingSupported(child)) return false;
  }
  return true;
}

/** Recursively close object schemas for strict mode (no extra keys allowed). */
function withStrictObjects(schema: JsonSchema): JsonSchema {
  const next: JsonSchema = { ...schema, additionalProperties: false };
  const properties = asSchema(schema.properties);
  if (properties) {
    next.properties = Object.fromEntries(
      Object.entries(properties).map(([name, value]) => {
        const child = asSchema(value);
        return [name, child?.type === "object" ? withStrictObjects(child) : value];
      }),
    );
  }
  return next;
}

/**
 * Upgrade a native function definition for the OpenAI provider's strict
 * structured tool calling — the protocol-level statement that the arguments are
 * a hard contract, not a suggestion.
 *
 * The OpenAI-COMPATIBLE abstraction is untouched: `strict` is an OpenAI-specific
 * request field, so any other provider receives the definition byte-for-byte
 * (and a schema with optional properties is left non-strict even for OpenAI).
 */
export function applyStrictToolCalling(
  definition: LLMToolDefinition,
  provider: string,
): LLMToolDefinition {
  if (provider !== "openai") return definition;
  const parameters = definition.function.parameters;
  if (!strictToolCallingSupported(parameters)) return definition;
  return {
    ...definition,
    function: {
      ...definition.function,
      strict: true,
      parameters: withStrictObjects(parameters as JsonSchema),
    },
  };
}
