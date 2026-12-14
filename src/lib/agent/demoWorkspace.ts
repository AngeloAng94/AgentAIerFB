// ── AgentAIer: Demo workspace policy (pure) ──────────────────────────────────
//
// DEMO MODE  ≠  ANONYMOUS AUTHENTICATION.
//
// A demo workspace belongs to a REAL authenticated user (a verified email
// identity — see the auth model in README). "Demo" here describes the
// workspace's execution/permission policy for that owner, never the absence of
// an identity:
//
//   • Demo execution mode is the default for a demo workspace;
//   • the deployment's PLATFORM credential is never spent automatically by a
//     demo workspace (an operator can opt in explicitly with
//     AGENTAIER_DEMO_PLATFORM_KEY=1);
//   • demo quotas are stricter than the standard per-user quotas;
//   • no administrative privileges, and the workspace stays bound to the
//     owner's own userId — there is no shared demo account and no cross-user
//     visibility.
//
// This module is pure so the UI, the backend and the tests all read the same
// numbers instead of restating them.

/** Runs per hour for a demo workspace (standard accounts get the deployment limit). */
export const DEMO_RUN_LIMIT_PER_HOUR = 20;

/** Schedules a demo workspace may create. */
export const DEMO_SCHEDULE_LIMIT = 3;

/** The execution mode a demo workspace defaults to. */
export const DEMO_EXECUTION_MODE = "demo" as const;

export interface DemoPolicy {
  /** Runs per hour allowed for this owner. */
  runLimitPerHour: number;
  scheduleLimit: number;
  executionMode: typeof DEMO_EXECUTION_MODE;
  /** Platform (deployment-wide) LLM credential is withheld from demo owners. */
  platformCredentialWithheld: boolean;
  /** A demo workspace never has administrative privileges. */
  admin: false;
  /** Data (agents, runs, secrets) stays scoped to the owner's own userId. */
  isolatedWorkspace: true;
}

export const DEMO_POLICY: DemoPolicy = {
  runLimitPerHour: DEMO_RUN_LIMIT_PER_HOUR,
  scheduleLimit: DEMO_SCHEDULE_LIMIT,
  executionMode: DEMO_EXECUTION_MODE,
  platformCredentialWithheld: true,
  admin: false,
  isolatedWorkspace: true,
};

/** True when the operator deliberately allows demo workspaces to use the platform key. */
export function operatorAllowsDemoPlatformKey(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return /^(1|true|yes|on)$/i.test(String(env.AGENTAIER_DEMO_PLATFORM_KEY ?? ""));
}

/**
 * May this owner spend the deployment's PLATFORM LLM credential?
 *
 * Non-demo owners: unchanged (the existing endpoint rules still decide).
 * Demo owners: NO by default — a demo workspace must not silently consume the
 * production platform key. The operator can opt in explicitly.
 */
export function platformCredentialAllowedForOwner(opts: {
  isDemoAccount: boolean;
  operatorAllowsDemoPlatformKey?: boolean;
}): boolean {
  if (!opts.isDemoAccount) return true;
  return opts.operatorAllowsDemoPlatformKey === true;
}

/** Effective per-hour run limit for an owner (demo workspaces are stricter). */
export function runLimitForOwner(opts: { isDemoAccount: boolean; standardLimit: number }): number {
  return opts.isDemoAccount
    ? Math.min(DEMO_RUN_LIMIT_PER_HOUR, opts.standardLimit)
    : opts.standardLimit;
}
