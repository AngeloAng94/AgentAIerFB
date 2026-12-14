/**
 * Password-auth flow rules — pure, UI-independent, testable.
 *
 * These helpers carry the decisions that must NOT be re-implemented (or
 * re-worded) inside a component:
 *
 *  • the password policy the library enforces server-side (Scrypt hashing in
 *    `@convex-dev/auth`'s Password provider requires >= 8 characters);
 *  • stable error CODES, so no screen ever renders a raw server message;
 *  • enumeration-safe copy for password recovery: the reset request always
 *    answers with the SAME message whether or not the email exists.
 */

/** Mirrors `validateDefaultPasswordRequirements` in the Password provider. */
export const PASSWORD_MIN_LENGTH = 8;

/** Where a reset request always lands, regardless of whether the mail was sent. */
export const RESET_ALWAYS_NEUTRAL = true;

export type AuthErrorCode =
  | "INVALID_CREDENTIALS"
  | "EMAIL_IN_USE"
  | "WEAK_PASSWORD"
  | "PASSWORDS_DO_NOT_MATCH"
  | "INVALID_CODE"
  | "EXPIRED_CODE"
  | "RATE_LIMITED"
  | "AUTH_EMAIL_NOT_CONFIGURED"
  | "AUTH_EMAIL_SEND_FAILED"
  | "UNKNOWN";

export type PasswordCheck =
  | { ok: true }
  | { ok: false; code: "WEAK_PASSWORD" | "PASSWORDS_DO_NOT_MATCH" };

/** Password rules for the "create account" / "choose a new password" forms. */
export function checkNewPassword(
  password: string,
  confirmation: string,
): PasswordCheck {
  // Order matters for UX: a mismatch is the more actionable message, but a
  // too-short password is what the server would reject, so check length first
  // only when the confirmation is present and equal.
  if (confirmation !== "" && password !== confirmation) {
    return { ok: false, code: "PASSWORDS_DO_NOT_MATCH" };
  }
  if (password.length < PASSWORD_MIN_LENGTH) {
    return { ok: false, code: "WEAK_PASSWORD" };
  }
  return { ok: true };
}

/**
 * Map anything the auth layer can throw into a stable code.
 *
 * SECURITY: "Invalid credentials" is the SAME server answer for an unknown
 * email and for a wrong password, and this mapping collapses both (plus the
 * library's internal `InvalidAccountId` marker) into one code, so the UI can
 * never reveal whether an account exists.
 */
export function authErrorCode(error: unknown): AuthErrorCode {
  const raw = errorText(error).toLowerCase();
  if (raw === "") return "UNKNOWN";

  // Credentials: unknown account, wrong password, or the internal account
  // marker — deliberately indistinguishable.
  // (see also resetRequestPresentation: recovery requests never branch at all)
  if (
    raw.includes("invalid credentials") ||
    raw.includes("invalidaccountid") ||
    raw.includes("invalid account") ||
    raw.includes("no such account") ||
    raw.includes("account not found")
  ) {
    return "INVALID_CREDENTIALS";
  }
  if (raw.includes("rate") && (raw.includes("limit") || raw.includes("attempt"))) {
    return "RATE_LIMITED";
  }
  if (raw.includes("too many")) return "RATE_LIMITED";
  if (raw.includes("already exists")) return "EMAIL_IN_USE";
  if (raw.includes("invalid password") || raw.includes("password requirement")) {
    return "WEAK_PASSWORD";
  }
  if (raw.includes("expired")) return "EXPIRED_CODE";
  if (raw.includes("invalid code") || raw.includes("invalid verification")) {
    return "INVALID_CODE";
  }
  if (raw.includes("auth_email_not_configured")) return "AUTH_EMAIL_NOT_CONFIGURED";
  if (raw.includes("auth_email_send_failed")) return "AUTH_EMAIL_SEND_FAILED";
  if (raw.includes("missing `password`") || raw.includes("missing flow")) return "UNKNOWN";
  return "UNKNOWN";
}

/** Best-effort text extraction from Convex/standard errors (never leaks a value). */
function errorText(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) {
    const data = (error as Error & { data?: unknown }).data;
    if (typeof data === "string") return `${data} ${error.message}`;
    return error.message;
  }
  if (error && typeof error === "object") {
    const maybeData = (error as { data?: unknown }).data;
    if (typeof maybeData === "string") return maybeData;
    try {
      return JSON.stringify(error);
    } catch {
      return "";
    }
  }
  return "";
}

/**
 * True when a reset request must NOT reveal anything about the account.
 * Kept as a named predicate so the intent is explicit at the call site and
 * enforced by a regression test.
 */
export function isEnumerationSensitive(code: AuthErrorCode): boolean {
  return code === "INVALID_CREDENTIALS" || code === "EMAIL_IN_USE" || code === "UNKNOWN";
}

/** The one message a reset request may show, whatever happened server-side. */
export type ResetRequestPresentation = {
  status: "neutral";
  messageKey: "auth.resetSentNeutral";
};

/**
 * Presentation for a password-reset request.
 *
 * It INTENTIONALLY ignores its input. Whether the address exists, whether the
 * mail was queued, whether this deployment can send email at all — the screen is
 * identical, which is the only reason the form cannot be used to discover
 * whether an account exists. The behaviour is pinned by a regression test that
 * feeds it a success, an unknown-account error and a transport failure and
 * asserts one outcome.
 */
export function resetRequestPresentation(_outcome: {
  error?: unknown;
}): ResetRequestPresentation {
  return { status: "neutral", messageKey: "auth.resetSentNeutral" };
}
