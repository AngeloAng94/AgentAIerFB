/**
 * Scheduler policy — the cost-amplification guards of the ONE runtime.
 *
 * A schedule is a real, repeating trigger: it keeps spending model tokens and
 * tool calls after the person who created it has walked away. That makes an
 * unbounded scheduler a cost-amplification primitive, so the limits below are
 * enforced in the product, not merely documented:
 *
 *   • a minimum cadence, so an agent cannot schedule itself every minute;
 *   • a per-user schedule cap, so one account cannot fill the platform cron;
 *   • the scheduler TOOL requires human approval by default, so an agent cannot
 *     unilaterally decide to start recurring work;
 *   • a scheduled run may not create further recurring schedules unless the
 *     operator explicitly allows it (no unbounded schedule trees).
 *
 * Pure module (no Convex, no Node) so the runtime, the schedules module and the
 * regression suite all read the SAME numbers.
 */

/** Smallest allowed interval for a repeating schedule, in minutes. */
export const SCHEDULE_MIN_CADENCE_MINUTES = 15;

/**
 * How often the platform cron sweeps due schedules (delivery granularity, NOT a
 * cadence limit). One constant so the cron and every UI description agree.
 */
export const SCHEDULE_SWEEP_INTERVAL_MINUTES = 5;

/** Hard cap on how many schedules one account may own. */
export const MAX_SCHEDULES_PER_USER = 25;

/** Cap on scheduled executions one account may start per hour. */
export const MAX_SCHEDULED_RUNS_PER_USER_PER_HOUR = 120;

/** Cap on deployment API runs one owner may start per minute. */
export const MAX_API_RUNS_PER_OWNER_PER_MINUTE = 60;

/** Cap on total runs (any origin) one owner may start per hour. */
export const MAX_RUNS_PER_OWNER_PER_HOUR = 600;

/** The two cadence shapes the product supports (mirrors the schema validator). */
export type Cadence =
  | { kind: "minutes"; every: number }
  | { kind: "daily"; hour: number; minute: number };

/** Minimum cadence enforced by the product (operator-overridable upward only). */
export function minCadenceMinutes(env: Record<string, string | undefined> = process.env): number {
  const raw = Number(env.AGENTAIER_MIN_SCHEDULE_MINUTES);
  if (!Number.isFinite(raw) || raw <= 0) return SCHEDULE_MIN_CADENCE_MINUTES;
  // Configuration may only make the floor STRICTER, never weaker than the
  // product default (a deployment cannot opt out of the cost guard).
  return Math.max(SCHEDULE_MIN_CADENCE_MINUTES, Math.floor(raw));
}

/** True when a parsed cadence satisfies the minimum-cadence guard. */
export function cadenceAllowed(
  cadence: Cadence,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (cadence.kind === "daily") return true;
  const every = Math.round(cadence.every);
  return Number.isFinite(every) && every >= minCadenceMinutes(env);
}

export interface CadenceOption {
  key: string;
  label: string;
  cadence: Cadence;
}

/**
 * The cadence choices the product actually supports, derived from the policy
 * floor — never hardcoded in the UI.
 *
 * This is what stops the UI from offering a cadence the backend refuses (the
 * audit found an "Every 5 minutes" option while the minimum was 15).
 */
export function supportedCadenceOptions(
  minMinutes: number = SCHEDULE_MIN_CADENCE_MINUTES,
): CadenceOption[] {
  const rawFloor = Math.floor(minMinutes);
  const floor = Math.max(
    SCHEDULE_MIN_CADENCE_MINUTES,
    Number.isFinite(rawFloor) && rawFloor > 0 ? rawFloor : SCHEDULE_MIN_CADENCE_MINUTES,
  );
  const options: CadenceOption[] = [];
  const addMinutes = (every: number) => {
    if (every < floor) return;
    if (options.some((o) => o.cadence.kind === "minutes" && o.cadence.every === every)) return;
    const hours = every / 60;
    const label =
      every >= 60 && Number.isInteger(hours)
        ? `Every ${hours} hour${hours === 1 ? "" : "s"}`
        : `Every ${every} minutes`;
    options.push({ key: `${every}m`, label, cadence: { kind: "minutes", every } });
  };
  addMinutes(floor);
  addMinutes(30);
  addMinutes(60);
  options.push({
    key: "daily",
    label: "Every day at 08:00 UTC",
    cadence: { kind: "daily", hour: 8, minute: 0 },
  });
  return options;
}

/** Human-readable refusal, used verbatim in traces and API errors. */
export function cadenceRefusalMessage(
  env: Record<string, string | undefined> = process.env,
): string {
  return `The minimum schedule cadence is ${minCadenceMinutes(env)} minutes.`;
}

/**
 * Does the Scheduler tool require human approval?
 * Secure by default; a deployment may waive it explicitly.
 */
export function schedulerRequiresApproval(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = String(env.AGENTAIER_SCHEDULER_REQUIRE_APPROVAL ?? "").trim();
  if (raw === "") return true;
  return /^(1|true|yes|on)$/i.test(raw);
}

/**
 * May a SCHEDULED run create another recurring schedule?
 * Off by default: scheduled runs must not silently build an execution tree.
 */
export function scheduleRecursionAllowed(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return /^(1|true|yes|on)$/i.test(String(env.AGENTAIER_ALLOW_SCHEDULE_RECURSION ?? ""));
}

/** Coded refusal used when a scheduled run tries to schedule more work. */
export const SCHEDULE_RECURSION_REFUSED =
  "SCHEDULER_RECURSION_REFUSED: A scheduled run cannot create another recurring schedule. Create it from the product or allow recursion explicitly for this deployment.";

/** Coded refusal used when an account is at its schedule cap. */
export function scheduleCapMessage(limit = MAX_SCHEDULES_PER_USER): string {
  return `SCHEDULER_LIMIT_REACHED: This account already has ${limit} schedules, which is the maximum. Delete one before creating another.`;
}
