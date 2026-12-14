import { describe, expect, it } from "vitest";
import {
  PASSWORD_MIN_LENGTH,
  authErrorCode,
  checkNewPassword,
  isEnumerationSensitive,
  resetRequestPresentation,
  type AuthErrorCode,
} from "./flows";

/**
 * Password-authentication flow contract.
 *
 * These are the properties the product promises on the auth surface:
 *  • one password policy, shared with the server-side Scrypt requirement;
 *  • failures become stable CODES, never raw server text;
 *  • credential failures are indistinguishable (no user enumeration);
 *  • a recovery request never reveals whether an account exists.
 */

describe("password policy", () => {
  it("accepts a password at or above the minimum length", () => {
    expect(checkNewPassword("a".repeat(PASSWORD_MIN_LENGTH), "a".repeat(PASSWORD_MIN_LENGTH))).toEqual({
      ok: true,
    });
    expect(checkNewPassword("correct horse battery", "correct horse battery")).toEqual({ ok: true });
  });

  it("rejects a password shorter than the library's requirement", () => {
    const tooShort = "short12".slice(0, PASSWORD_MIN_LENGTH - 1);
    expect(checkNewPassword(tooShort, tooShort)).toEqual({ ok: false, code: "WEAK_PASSWORD" });
    // An empty form is a missing password, not a mismatch.
    expect(checkNewPassword("", "")).toEqual({ ok: false, code: "WEAK_PASSWORD" });
  });

  it("rejects a mismatched confirmation before complaining about length", () => {
    expect(checkNewPassword("password-one", "password-two")).toEqual({
      ok: false,
      code: "PASSWORDS_DO_NOT_MATCH",
    });
    expect(checkNewPassword("pw", "other-pw")).toEqual({
      ok: false,
      code: "PASSWORDS_DO_NOT_MATCH",
    });
  });

  it("treats an omitted confirmation as not-yet-a-mismatch", () => {
    // Sign-in only sends a password; the confirmation is empty there.
    expect(checkNewPassword("a-long-enough-password", "")).toEqual({ ok: true });
  });
});

describe("error mapping", () => {
  it("collapses unknown account, wrong password and the internal marker into one code", () => {
    const inputs = [
      new Error("Invalid credentials"),
      new Error("InvalidAccountId"),
      new Error("Account not found"),
      new Error("Uncaught Error: Invalid credentials"),
      "Invalid credentials",
      { data: "InvalidAccountId" },
    ];
    const codes = inputs.map((input) => authErrorCode(input));
    expect(new Set(codes).size).toBe(1);
    expect(codes[0]).toBe("INVALID_CREDENTIALS");
  });

  it("maps the remaining library failures to specific codes", () => {
    const cases: Array<[unknown, AuthErrorCode]> = [
      [new Error("Account ada@example.com already exists"), "EMAIL_IN_USE"],
      [new Error("Invalid password"), "WEAK_PASSWORD"],
      [new Error("Invalid code"), "INVALID_CODE"],
      [new Error("Expired verification code"), "EXPIRED_CODE"],
      [new Error("Too many failed attempts"), "RATE_LIMITED"],
      [new Error("AUTH_EMAIL_NOT_CONFIGURED: VLY_EMAIL_API_KEY is not set"), "AUTH_EMAIL_NOT_CONFIGURED"],
      [new Error("AUTH_EMAIL_SEND_FAILED: the verification email provider answered 401"), "AUTH_EMAIL_SEND_FAILED"],
    ];
    for (const [input, expected] of cases) {
      expect(authErrorCode(input), String(input)).toBe(expected);
    }
  });

  it("returns codes only, never prose or the raw input", () => {
    const codes = [
      authErrorCode(new Error("Invalid credentials for ada@example.com")),
      authErrorCode(new Error("Something exploded at /secret/path")),
      authErrorCode(undefined),
      authErrorCode(null),
      authErrorCode({}),
      authErrorCode(() => "x"),
    ];
    for (const code of codes) {
      expect(code).toMatch(/^[A-Z_]+$/);
      expect(code).not.toContain("@");
      expect(code).not.toMatch(/ /);
    }
  });

  it("does not throw on hostile inputs", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => authErrorCode(circular)).not.toThrow();
    expect(() => authErrorCode(Symbol("nope") as unknown)).not.toThrow();
  });

  it("flags the codes that must never be shown during recovery", () => {
    expect(isEnumerationSensitive("INVALID_CREDENTIALS")).toBe(true);
    expect(isEnumerationSensitive("EMAIL_IN_USE")).toBe(true);
    expect(isEnumerationSensitive("UNKNOWN")).toBe(true);
    expect(isEnumerationSensitive("INVALID_CODE")).toBe(false);
  });
});

describe("password reset request is enumeration-proof", () => {
  it("presents one identical outcome for success, unknown account and a transport failure", () => {
    const outcomes = [
      resetRequestPresentation({}),
      resetRequestPresentation({ error: new Error("InvalidAccountId") }),
      resetRequestPresentation({ error: new Error("Invalid credentials") }),
      resetRequestPresentation({ error: new Error("AUTH_EMAIL_SEND_FAILED") }),
      resetRequestPresentation({ error: new Error("AUTH_EMAIL_NOT_CONFIGURED") }),
    ];
    const serialized = outcomes.map((outcome) => JSON.stringify(outcome));
    expect(new Set(serialized).size).toBe(1);
    expect(outcomes[0]).toEqual({
      status: "neutral",
      messageKey: "auth.resetSentNeutral",
    });
  });

  it("never returns a message that depends on the account", () => {
    const presentation = resetRequestPresentation({ error: new Error("no such account") });
    expect(JSON.stringify(presentation)).not.toMatch(/account|email|exist/i);
  });
});
