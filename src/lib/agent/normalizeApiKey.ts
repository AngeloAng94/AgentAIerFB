// ── AgentAIer: API-key normalization (copy/paste safety) ─────────────────────
//
// A credential that comes from a password manager, a clipboard, an email or a
// spreadsheet can carry formatting the user never intended: a line break, a tab,
// a zero-width joiner, a BOM. Those characters are not part of any API key, and
// they are exactly what makes an HTTP client reject the request with
// `Invalid character in header content ["Authorization"]`.
//
// This module is the SINGLE place that turns "what the user pasted" into "what
// is sent". Two rules:
//
//   1. Strip only characters that can demonstrably never be part of a header
//      credential: whitespace and invisible formatting characters.
//   2. Everything else must be printable ASCII (`^[\x21-\x7E]+$`). If invalid
//      visible/control characters remain, the key is REFUSED with
//      LLM_KEY_INVALID_FORMAT instead of being silently rewritten.
//
// The visible characters of a key are never altered: no case changes, no prefix
// rewriting, no punctuation changes, no truncation, no regeneration. `clean:
// sk-proj-AbC123xyz` stays exactly `sk-proj-AbC123xyz`.
//
// The functions are pure and free of Node/browser APIs, so the same helper runs
// in the Settings UI, in mutations, in the vault read path and in the provider
// transport.

/** Stable code for "this credential cannot be sent as an HTTP header value". */
export const LLM_KEY_INVALID_FORMAT = "LLM_KEY_INVALID_FORMAT";

/**
 * Safe, value-free message. It never contains the credential, part of it, or the
 * offending character — only what the user has to do.
 */
export const API_KEY_FORMAT_MESSAGE =
  "The API key contains characters that cannot be sent. Paste the key again without formatting or line breaks.";

/** Message for input that carries no credential at all after normalization. */
export const API_KEY_EMPTY_MESSAGE = "The API key is empty. Paste the key again.";

/**
 * Invisible formatting characters that are never part of a credential:
 *   U+00AD soft hyphen, U+200B..U+200D zero-width space/non-joiner/joiner,
 *   U+2060 word joiner, U+FEFF byte-order mark.
 * (`\s` already covers U+FEFF, but it is listed here explicitly so the intent of
 * the rules above is readable.)
 */
const INVISIBLE_FORMATTING = /[\u00AD\u200B-\u200D\u2060\uFEFF]/g;

/** Any whitespace: space, tab, CR, LF, non-breaking space, line/paragraph separators. */
const WHITESPACE = /\s+/g;

/** A credential must be printable ASCII once formatting is removed. */
const HEADER_SAFE_VALUE = /^[\x21-\x7E]+$/;

/**
 * Remove copy/paste formatting from a candidate credential.
 * Only whitespace and invisible formatting characters are removed; every visible
 * character is preserved exactly as typed.
 */
export function normalizeApiKey(raw: unknown): string {
  return String(raw ?? "")
    .replace(INVISIBLE_FORMATTING, "")
    .replace(WHITESPACE, "");
}

export interface ApiKeyFormatCheck {
  ok: boolean;
  /** The normalized credential. Present only when `ok` is true. */
  key: string;
  /** `LLM_KEY_INVALID_FORMAT` when the value cannot be sent. */
  code?: string;
  /** Safe message, never containing the credential. */
  message?: string;
}

/**
 * Normalize and validate a candidate credential.
 *
 * Returns `ok: false` (never a rewritten key) when nothing remains after
 * normalization, or when something that is not printable ASCII remains — a real
 * credential is printable ASCII, so this refuses rather than guesses.
 */
export function normalizeAndValidateApiKey(raw: unknown): ApiKeyFormatCheck {
  const key = normalizeApiKey(raw);
  if (key === "") {
    return { ok: false, key: "", code: LLM_KEY_INVALID_FORMAT, message: API_KEY_EMPTY_MESSAGE };
  }
  if (!HEADER_SAFE_VALUE.test(key)) {
    return { ok: false, key: "", code: LLM_KEY_INVALID_FORMAT, message: API_KEY_FORMAT_MESSAGE };
  }
  return { ok: true, key };
}

/** `null` when the value can be sent; otherwise a safe, coded description. */
export function apiKeyFormatError(
  raw: unknown,
): { code: string; message: string } | null {
  const check = normalizeAndValidateApiKey(raw);
  if (check.ok) return null;
  return { code: check.code as string, message: check.message as string };
}

/**
 * True when a raw error coming out of the HTTP stack is the "credential could not
 * be placed in a header" failure. Node reports it as
 * `TypeError [ERR_INVALID_CHAR]: Invalid character in header content ["Authorization"]`;
 * the transport maps it to LLM_KEY_INVALID_FORMAT so the raw exception is never
 * presented to the user.
 */
export function isHeaderValidationError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  const code = (error as { code?: unknown } | null)?.code;
  if (String(code ?? "") === "ERR_INVALID_CHAR") return true;
  return /invalid character in header content|invalid header value|ERR_INVALID_CHAR/i.test(
    message,
  );
}
