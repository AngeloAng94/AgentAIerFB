import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";
import { SCHEDULE_SWEEP_INTERVAL_MINUTES } from "../lib/agent/schedulerPolicy";

/**
 * REAL scheduler trigger.
 *
 * Every 5 minutes Convex invokes `schedules.tick`, which claims every due
 * schedule (atomically advancing `nextRunAt`) and hands it to the SAME runtime
 * the Test Lab and the deployment API use (`internal.runtime.runForSchedule`).
 *
 * The sweep interval is a delivery granularity, not a cadence limit: the minimum
 * user-settable cadence is 15 minutes (`schedulerPolicy.SCHEDULE_MIN_CADENCE_MINUTES`),
 * so a due schedule starts within one 5-minute sweep of its due time.
 *
 * There is no second execution engine and no client-side timer: a schedule that
 * is due really runs, and one that is not due really does not.
 */
const crons = cronJobs();

crons.interval(
  "agentai-due-schedules",
  { minutes: SCHEDULE_SWEEP_INTERVAL_MINUTES },
  internal.schedules.tick,
  {},
);

// Approval gates expire: a run paused for a human who never answers is closed
// explicitly (APPROVAL_EXPIRED) instead of waiting forever. Swept every 5
// minutes; a gate's own TTL (24h by default) is what decides expiry.
crons.interval(
  "agentai-expired-approvals",
  { minutes: SCHEDULE_SWEEP_INTERVAL_MINUTES },
  internal.approvals.expireDue,
  {},
);

// Stuck-run recovery: an execution that died while marked `running` (deploy,
// timeout, eviction) is closed as EXECUTION_TIMEOUT instead of staying live
// forever. Swept every 5 minutes against the 15-minute staleness window.
// Idempotent, and it never resumes an interrupted side effect.
crons.interval(
  "agentai-stuck-executions",
  { minutes: SCHEDULE_SWEEP_INTERVAL_MINUTES },
  internal.executions.recoverStale,
  {},
);

export default crons;
