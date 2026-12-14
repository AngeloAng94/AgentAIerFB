import { Password } from "@convex-dev/auth/providers/Password";
import { passwordResetEmail, passwordVerifyEmail } from "./passwordEmails";

/**
 * The configured email + password provider.
 *
 * Extracted from ./auth.ts so the exact configuration the deployment registers
 * is the one the tests exercise (hashing, flows, reset/verify wiring).
 *
 * Hashing: the provider uses Scrypt from Lucia. Plaintext passwords and their
 * hashes are handled entirely server-side — `authorize` returns a user id, never
 * credential material — and no query in this codebase selects `secret`.
 *
 * `verify` also drives `shouldLinkViaEmail`, which is what stops a password
 * sign-up with an already-verified address from creating a second user (and a
 * second, empty workspace) for the same email.
 */
export const passwordProvider = Password({
  verify: passwordVerifyEmail,
  reset: passwordResetEmail,
  // The sign-up form collects a name: persist it on the user profile instead of
  // dropping it (the library's default profile only carries the email).
  profile: (params) => {
    const name = typeof params.name === "string" ? params.name.trim() : "";
    return {
      email: String(params.email ?? ""),
      ...(name ? { name } : {}),
    };
  },
});
