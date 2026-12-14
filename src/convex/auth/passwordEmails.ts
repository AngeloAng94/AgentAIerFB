import { Email } from "@convex-dev/auth/providers/Email";
import { generateNumericCode, sendAuthEmail } from "./sendAuthEmail";

/**
 * Email providers for the password flows.
 *
 * Both reuse the deployment's existing auth-email transport (the same one the
 * sign-in OTP provider uses), so there is exactly one sender in the system.
 *
 * `passwordVerifyEmail` proves ownership of the address once, when an account
 * is created (or when an account has never been verified). `passwordResetEmail`
 * sends the recovery code. Neither is a sign-in provider: normal access is
 * email + password.
 */

const CODE_TTL_SECONDS = 60 * 15; // 15 minutes, same window as sign-in OTP

/** Sent once to prove the email belongs to the person creating the account. */
export const passwordVerifyEmail = Email({
  id: "password-verify",
  maxAge: CODE_TTL_SECONDS,
  async generateVerificationToken() {
    return generateNumericCode(6);
  },
  async sendVerificationRequest({ identifier: email, token }) {
    await sendAuthEmail({ email, code: token });
  },
});

/** Sent by "Forgot password?" to authorize choosing a new password. */
export const passwordResetEmail = Email({
  id: "password-reset",
  maxAge: CODE_TTL_SECONDS,
  async generateVerificationToken() {
    return generateNumericCode(6);
  },
  async sendVerificationRequest({ identifier: email, token }) {
    await sendAuthEmail({ email, code: token });
  },
});
