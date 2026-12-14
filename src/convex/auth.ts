// Authentication providers for this deployment.
//
// V1.0 TRUST BOUNDARY: identity is only ever issued by this deployment's own
// providers (a verified email address) or by the configured federated issuer in
// `auth.config.ts`. The `Anonymous` guest provider has been REMOVED on purpose:
//
//   • there is no anonymous production authentication path;
//   • "Continue as Guest" is replaced by an authenticated demo workspace
//     (see src/convex/demoWorkspace.ts) that requires a real sign-in;
//   • demo mode is an EXECUTION mode, never an authentication mode.
//
// Sessions minted by the removed provider are additionally refused server-side
// (see `assertAccountIdentity` in ./authz), so an old anonymous token cannot be
// used to reach the application.
//
// ── Sign-in model ───────────────────────────────────────────────────────────
// Normal access is EMAIL + PASSWORD (see ./auth/passwordProvider). Passwords are
// hashed with Scrypt by the provider itself; plaintext and hashes never leave
// the server.
//
//   • the address is verified once, at account creation, with a 6-digit code —
//     a one-time step, never a per-login one;
//   • "Forgot password?" sends a recovery code before a new password can be set;
//   • `emailOtp` stays registered as the fallback/recovery path for identities
//     created before passwords existed, and is not part of the normal login.

import { convexAuth } from "@convex-dev/auth/server";
import { emailOtp } from "./auth/emailOtp";
import { passwordProvider } from "./auth/passwordProvider";

export const { auth, signIn, signOut, store, isAuthenticated } = convexAuth({
  providers: [passwordProvider, emailOtp],
});
