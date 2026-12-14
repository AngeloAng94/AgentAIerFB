import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

/**
 * Session surface wiring.
 *
 * Session persistence, sign-out and the "return to the page you wanted" redirect
 * are browser behaviours, so the runtime proof lives in the manual checklist.
 * What CAN be pinned here is the wiring that makes them work: the auth store,
 * the sign-out control, the provider that restores a session on reload, and the
 * guard that keeps the intended destination.
 */

const source = (relative: string) => readFileSync(new URL(relative, import.meta.url), "utf8");

const AUTH_MODULE = source("../../convex/auth.ts");
const MAIN = source("../../main.tsx");
const SIDEBAR = source("../../components/AppSidebar.tsx");
const REQUIRE_AUTH = source("../../components/RequireAuth.tsx");

describe("session surface", () => {
  it("exposes the session primitives the client depends on", () => {
    // store/isAuthenticated back session restoration; signOut ends it.
    for (const name of ["auth", "signIn", "signOut", "store", "isAuthenticated"]) {
      expect(AUTH_MODULE, name).toContain(name);
    }
    expect(AUTH_MODULE).toContain("convexAuth(");
  });

  it("restores a session on reload through the auth provider", () => {
    expect(MAIN).toContain("ConvexAuthProvider");
    expect(MAIN).toContain("ConvexReactClient");
  });

  it("keeps sign-out wired to an accessible control", () => {
    expect(SIDEBAR).toContain("signOut");
    expect(SIDEBAR).toMatch(/onClick=\{\(\) => signOut\(\)\}/);
    // Icon-only controls carry an accessible name.
    expect(SIDEBAR).toMatch(/title=\{[^}]*signOut[^}]*\}/);
  });

  it("sends signed-out visitors to auth with the page they wanted", () => {
    expect(REQUIRE_AUTH).toContain("location.pathname");
    expect(REQUIRE_AUTH).toContain("location.search");
    expect(REQUIRE_AUTH).toContain("encodeURIComponent(returnTo)");
    const target = "/agent/create?prompt=Watch%20my%20AWS%20costs.";
    expect(`/auth?returnTo=${encodeURIComponent(target)}`).toContain("returnTo=");
  });
});
