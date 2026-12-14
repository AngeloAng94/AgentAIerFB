import { Email } from "@convex-dev/auth/providers/Email";
import { generateNumericCode, sendAuthEmail } from "./sendAuthEmail";

/**
 * Email OTP provider — server-side only.
 *
 * KEPT DELIBERATELY. Normal product access is email + password
 * (see ./auth.ts → `Password`), but this provider stays registered because it
 * is the recovery path for identities that were created before passwords
 * existed, and it is the only way such an account can still be reached. It is
 * no longer the mandatory first step of signing in.
 *
 * The code is six random digits with a 15-minute window; delivery goes through
 * the shared auth-email transport, which reads the sender credential from the
 * deployment environment at call time and never exposes it.
 */
const CODE_TTL_SECONDS = 60 * 15; // 15 minutes

export const emailOtp = Email({
  id: "email-otp",
  maxAge: CODE_TTL_SECONDS,
  // This function can be asynchronous
  async generateVerificationToken() {
    return generateNumericCode(6);
  },
  async sendVerificationRequest({ identifier: email, token }) {
    await sendAuthEmail({ email, code: token });
  },
});
