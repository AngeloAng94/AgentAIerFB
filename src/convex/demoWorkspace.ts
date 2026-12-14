import { v } from "convex/values";
import { internalQuery, mutation, query } from "./_generated/server";
import { requireUserId } from "./authz";
import {
  DEMO_POLICY,
  DEMO_EXECUTION_MODE,
  operatorAllowsDemoPlatformKey,
  type DemoPolicy,
} from "../lib/agent/demoWorkspace";

/**
 * Demo workspace — the authenticated "Try AgentAIer Demo" flow.
 *
 * Replaces guest/anonymous access: the demo is an authenticated user's own
 * workspace, with a recorded demo policy (Demo execution mode, stricter quotas,
 * no admin privileges, platform credential withheld). There is NO shared demo
 * account and no cross-user visibility: the owner is always resolved from the
 * session, never from the payload.
 *
 * Codes: AUTH_REQUIRED (no session).
 */

export interface DemoWorkspaceView {
  active: true;
  activatedAt: number;
  /** Current configured execution mode of this workspace. */
  executionMode: "demo" | "live";
  policy: DemoPolicy;
  /** True when the deployment's platform LLM key exists but is withheld here. */
  platformCredentialWithheld: boolean;
  /** Where the workspace data lives (always the owner's own userId scope). */
  scope: "owner";
}

function viewFor(
  row: { activatedAt: number; status: string },
  configuredMode: "demo" | "live",
): DemoWorkspaceView {
  return {
    active: true,
    activatedAt: row.activatedAt,
    executionMode: configuredMode === "live" ? "live" : DEMO_EXECUTION_MODE,
    policy: DEMO_POLICY,
    platformCredentialWithheld:
      DEMO_POLICY.platformCredentialWithheld && !operatorAllowsDemoPlatformKey(),
    scope: "owner",
  };
}

/**
 * Activate the demo workspace for the AUTHENTICATED user. Idempotent: a second
 * call returns the same profile instead of creating a second identity (this is
 * why repeatedly "starting the demo" cannot mint fresh accounts or fresh
 * quota — one verified email address = one identity).
 */
export const activate = mutation({
  args: {},
  handler: async (ctx): Promise<DemoWorkspaceView> => {
    // Authorization: the owner comes from the session, never from the payload.
    const userId = await requireUserId(ctx);
    const owner = String(userId);

    const existing = await ctx.db
      .query("demoWorkspaces")
      .withIndex("by_user", (q) => q.eq("userId", owner))
      .first();

    const settings = await ctx.db
      .query("settings")
      .withIndex("by_user", (q) => q.eq("userId", owner))
      .first();

    const activatedAt = existing?.activatedAt ?? Date.now();
    if (existing) {
      if (existing.status !== "active" || existing.admin !== false) {
        await ctx.db.patch(existing._id, { status: "active", admin: false });
      }
    } else {
      await ctx.db.insert("demoWorkspaces", {
        userId: owner,
        activatedAt,
        status: "active",
        runLimitPerHour: DEMO_POLICY.runLimitPerHour,
        admin: false,
      });
    }

    // A first-time demo workspace starts in Demo execution mode. An existing
    // explicit configuration (e.g. the owner's own key and Live mode) is left
    // untouched: the demo policy never silently rewrites a real decision.
    if (!settings) {
      await ctx.db.insert("settings", { userId: owner, llmMode: DEMO_EXECUTION_MODE });
      return viewFor({ activatedAt, status: "active" }, DEMO_EXECUTION_MODE);
    }

    return viewFor(
      { activatedAt, status: "active" },
      settings.llmMode === "live" ? "live" : "demo",
    );
  },
});

/**
 * The demo profile of the CURRENT user (no arguments on purpose: a client can
 * never ask about somebody else's workspace). `null` when the owner has not
 * activated a demo workspace.
 */
export const current = query({
  args: {},
  handler: async (ctx): Promise<DemoWorkspaceView | null> => {
    const userId = await requireUserId(ctx);
    const owner = String(userId);
    const row = await ctx.db
      .query("demoWorkspaces")
      .withIndex("by_user", (q) => q.eq("userId", owner))
      .first();
    if (!row || row.status !== "active") return null;

    const settings = await ctx.db
      .query("settings")
      .withIndex("by_user", (q) => q.eq("userId", owner))
      .first();
    return viewFor(row, settings?.llmMode === "live" ? "live" : "demo");
  },
});

/** Internal ownership probe used by the credential + quota resolution paths. */
export const isDemoOwner = internalQuery({
  args: { userId: v.string() },
  handler: async (ctx, args): Promise<boolean> => {
    const row = await ctx.db
      .query("demoWorkspaces")
      .withIndex("by_user", (q) => q.eq("userId", args.userId))
      .first();
    return !!row && row.status === "active";
  },
});
