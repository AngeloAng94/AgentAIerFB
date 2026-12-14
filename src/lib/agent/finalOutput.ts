// ── AgentAIer engine: final-output serialization ─────────────────────────────
//
// A model's final answer is not always a string. Asked for "exactly 5 items with
// title / publication date / significance / source URL", a model legitimately
// answers with a STRUCTURED `finalOutput` — an array of item objects. The runtime
// used to hand any non-string straight to `String(...)`, which turns an array of
// five objects into:
//
//   "[object Object],[object Object],[object Object],[object Object],[object Object]"
//
// …and that is what was persisted as the execution output (real Live execution
// k972nneszrtfkczeykqayh0hdn8fa90g). This module is the ONE policy applied
// wherever a model answer becomes the persisted output:
//
//   • a string IS the model's answer — preserved EXACTLY, byte for byte, so
//     every existing free-form/markdown response is untouched;
//   • an array or plain object is serialized as pretty JSON — readable and
//     lossless, never "[object Object]";
//   • a number / boolean / bigint is rendered as its text ("42", "true");
//   • null / undefined / any other shape (function, symbol) degrades to an empty
//     answer, never to "[object Object]";
//   • it NEVER throws — a circular or otherwise unserializable structure must
//     not kill a run that already produced an answer.
//
// Pure module: no Convex, no Node, no side effects.

/** True for a value JSON can represent as an object/array literal. */
function isStructuredValue(value: unknown): boolean {
  return typeof value === "object" && value !== null;
}

/**
 * Serialize a model's `finalOutput` into the string an execution persists.
 *
 * Deliberately NOT `String(value)`: `String` is the one coercion that destroys
 * structured output, because its result for any object is "[object Object]".
 */
export function serializeFinalOutput(value: unknown): string {
  // A string is the answer itself: preserve it exactly (markdown, prose,
  // pre-formatted text — nothing is re-encoded or normalized).
  if (typeof value === "string") return value;

  // "No answer" is represented consistently as the empty output, which the
  // runtime reports as "(no output produced)".
  if (value === undefined || value === null) return "";

  if (isStructuredValue(value)) {
    try {
      const json = JSON.stringify(value, null, 2);
      // JSON.stringify yields undefined for values it cannot represent
      // (functions, symbols) — a structured value otherwise always serializes.
      return typeof json === "string" ? json : "";
    } catch {
      // Circular / unserializable: degrade instead of throwing away the run.
      return "";
    }
  }

  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }

  // Functions and symbols are not a model answer.
  return "";
}
