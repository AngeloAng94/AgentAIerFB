import { v } from "convex/values";
import { mutation, internalMutation, query } from "./_generated/server";
import type { QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import { isOwned, requireOwnedAgent, requireUserId } from "./authz";
import {
  describeCadence,
  nextRunAt,
  scheduleCadenceValidator,
  type ScheduleCadence,
} from "./schema";
import {
  MAX_SCHEDULED_RUNS_PER_USER_PER_HOUR,
  MAX_SCHEDULES_PER_USER,
  SCHEDULE_RECURSION_REFUSED,
  cadenceAllowed,
  cadenceRefusalMessage,
  minCadenceMinutes,
  scheduleCapMessage,
  scheduleRecursionAllowed,
} from "../lib/agent/schedulerPolicy";

/**
 * Schedules — the REAL trigger of the scheduler.
 *
 * A schedule is persisted state, not a recorded intention: the Convex cron
 * (convex/crons.ts) calls `tick` every 5 minutes, `tick` claims every due schedule
 * atomically (advancing `nextRunAt` before scheduling the work) and hands it to
 * `internal.runtime.runForSchedule`, which runs the ONE AgentAIer runtime pinned
 * to the version recorded on the schedule.
 *
 * Ownership is always derived from the session (or from the schedule's own
 * owner when the runtime fires it); a client never supplies `userId`.
 */

/**
 * Parse a human/cron schedule expression into a cadence.
 * Supported: "every N minutes", "hourly", "daily HH:MM", "every day at HH:MM",
 * and the five-field cron form "M H * * *". Returns null when unparseable — the
 * caller reports the failure explicitly instead of guessing a cadence.
 */
export function parseCadence(expression: string): ScheduleCadence | null {
  const parsed = parseCadenceRaw(expression);
  // Cost guard at the source: no expression can yield a cadence below the
  // product minimum, so the Scheduler tool physically cannot create a
  // once-a-minute (or faster) repeating run.
  if (!parsed || !cadenceAllowed(parsed)) return null;
  return parsed;
}

/** Parsing without the cadence policy — used by the policy check itself. */
function parseCadenceRaw(expression: string): ScheduleCadence | null {
  const text = expression.trim().toLowerCase();
  if (text === "") return null;

  const everyMinutes = text.match(/^every\s+(\d+)\s*(?:min|mins|minute|minutes)$/);
  if (everyMinutes) {
    const every = Number(everyMinutes[1]);
    return every > 0 ? { kind: "minutes", every } : null;
  }

  if (text === "hourly" || /^every\s+hour(?:ly)?$/.test(text)) {
    return { kind: "minutes", every: 60 };
  }

  const named = text.match(/^(?:daily|every\s+day)(?:\s+at)?\s+(\d{1,2}):(\d{2})$/);
  if (named) {
    const hour = Number(named[1]);
    const minute = Number(named[2]);
    if (hour > 23 || minute > 59) return null;
    return { kind: "daily", hour, minute };
  }

  // Five-field cron: MINUTE HOUR * * * (the only shape with a deterministic
  // next run without a calendar engine).
  const cron = text.match(/^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/);
  if (cron) {
    const minute = Number(cron[1]);
    const hour = Number(cron[2]);
    if (hour > 23 || minute > 59) return null;
    return { kind: "daily", hour, minute };
  }

  return null;
}

const INVALID_SCHEDULE =
  "SCHEDULER_INVALID_SCHEDULE:Unsupported schedule expression. Use \"every N minutes\", \"hourly\", \"daily HH:MM\" or the cron form \"M H * * *\".";

/**
 * Count the owner's LIVE schedules and refuse past the per-user cap.
 * Enforced on every creation path (product, Scheduler tool, sessionless run) so
 * one account cannot fill the platform cron and starve everyone else.
 *
 * An ORPHAN schedule (its agent no longer exists) is not live work and must not
 * count against the quota (audit §12C): otherwise deleting an agent would
 * permanently consume the account's 25-schedule budget.
 */
async function assertScheduleCapacity(ctx: QueryCtx, userId: string): Promise<void> {
  const rows = await ctx.db
    .query("schedules")
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .collect();
  let live = 0;
  for (const row of rows) {
    const agent = await ctx.db.get(row.agentId);
    if (!agent || agent.userId !== userId) continue; // orphan: does not count
    live += 1;
  }
  if (live >= MAX_SCHEDULES_PER_USER) {
    throw new Error(scheduleCapMessage(MAX_SCHEDULES_PER_USER));
  }
}

/**
 * A scheduled run may only start more recurring work when the deployment says
 * so explicitly. Without this an agent could schedule itself, whose run
 * schedules another, building an unbounded execution tree.
 */
function assertRecursionPolicy(origin: string | undefined): void {
  if (origin === "schedule" && !scheduleRecursionAllowed()) {
    throw new Error(SCHEDULE_RECURSION_REFUSED);
  }
}

/** Create a schedule for one of the caller's agents (Studio / API). */
export const create = mutation({
  args: {
    agentId: v.id("agents"),
    name: v.string(),
    cadence: scheduleCadenceValidator,
    input: v.string(),
    mode: v.union(v.literal("demo"), v.literal("live")),
    /** Optional first run (defaults to the next occurrence after now). */
    startAt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const agent = await requireOwnedAgent(ctx, args.agentId);
    const userId = await requireUserId(ctx);
    const name = args.name.trim();
    if (name === "") throw new Error("INPUT_REQUIRED:A schedule name is required.");
    const input = args.input.trim();
    if (input === "") throw new Error("INPUT_REQUIRED:A schedule input is required.");
    // Cost guards: minimum cadence + per-account cap.
    if (!cadenceAllowed(args.cadence)) {
      throw new Error(`SCHEDULER_INVALID_SCHEDULE:${cadenceRefusalMessage()}`);
    }
    await assertScheduleCapacity(ctx, String(userId));

    const now = Date.now();
    const first = args.startAt && args.startAt > now ? args.startAt : nextRunAt(args.cadence, now);
    const scheduleId = await ctx.db.insert("schedules", {
      userId: String(userId),
      agentId: agent._id,
      // Pinned to the version published when the schedule was created.
      agentVersion: agent.version,
      name,
      cadence: args.cadence,
      input,
      mode: args.mode,
      enabled: true,
      nextRunAt: first,
      runCount: 0,
      createdAt: now,
      updatedAt: now,
    });
    return { scheduleId, nextRunAt: first, description: describeCadence(args.cadence) };
  },
});

/**
 * Create a schedule from the Scheduler TOOL during a Live Mode run.
 *
 * This is the bridge that makes the tool really executable: the agent's
 * requested cadence becomes persisted state that the cron will fire, instead of
 * a "recorded" note. An unparseable expression fails explicitly.
 */
export const createFromTool = mutation({
  args: {
    agentId: v.id("agents"),
    schedule: v.string(),
    task: v.string(),
    mode: v.union(v.literal("demo"), v.literal("live")),
    /** Where the requesting run came from (drives the recursion guard). */
    origin: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const agent = await requireOwnedAgent(ctx, args.agentId);
    const userId = await requireUserId(ctx);
    assertRecursionPolicy(args.origin);
    const cadence = parseCadence(args.schedule);
    if (!cadence) throw new Error(`${INVALID_SCHEDULE} ${cadenceRefusalMessage()}`);
    await assertScheduleCapacity(ctx, String(userId));

    const task = args.task.trim() || `Scheduled run of ${agent.name}`;
    const now = Date.now();
    const first = nextRunAt(cadence, now);
    const scheduleId = await ctx.db.insert("schedules", {
      userId: String(userId),
      agentId: agent._id,
      agentVersion: agent.version,
      name: task.slice(0, 120),
      cadence,
      // The scheduled run receives the task the model asked to repeat.
      input: task,
      // The schedule inherits the mode the run really used, so a Demo Mode run
      // still reports Demo Mode when the cron fires it.
      mode: args.mode,
      enabled: true,
      nextRunAt: first,
      runCount: 0,
      createdAt: now,
      updatedAt: now,
    });
    return { scheduleId: String(scheduleId), nextRunAt: first, description: describeCadence(cadence) };
  },
});

/**
 * Create a schedule from a run that has NO session (deployment API / webhook /
 * another scheduled run). The owner comes from the verified API key (or the
 * schedule) before this is called, and the agent is re-checked against it here —
 * no client-supplied `userId` ever reaches this function.
 */
export const createForOwner = internalMutation({
  args: {
    userId: v.string(),
    agentId: v.id("agents"),
    schedule: v.string(),
    task: v.string(),
    mode: v.union(v.literal("demo"), v.literal("live")),
    /** Where the requesting run came from (drives the recursion guard). */
    origin: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const agent = await ctx.db.get(args.agentId);
    if (!agent || agent.userId !== args.userId) throw new Error("NOT_FOUND:Agent not found.");
    assertRecursionPolicy(args.origin);
    const cadence = parseCadence(args.schedule);
    if (!cadence) throw new Error(`${INVALID_SCHEDULE} ${cadenceRefusalMessage()}`);
    await assertScheduleCapacity(ctx, args.userId);

    const task = args.task.trim() || `Scheduled run of ${agent.name}`;
    const now = Date.now();
    const first = nextRunAt(cadence, now);
    const scheduleId = await ctx.db.insert("schedules", {
      userId: args.userId,
      agentId: agent._id,
      agentVersion: agent.version,
      name: task.slice(0, 120),
      cadence,
      input: task,
      mode: args.mode,
      enabled: true,
      nextRunAt: first,
      runCount: 0,
      createdAt: now,
      updatedAt: now,
    });
    return {
      scheduleId: String(scheduleId),
      nextRunAt: first,
      description: describeCadence(cadence),
    };
  },
});

/** List the schedules of one of the caller's agents. */
export const listByAgent = query({
  args: { agentId: v.id("agents") },
  handler: async (ctx, args) => {
    await requireOwnedAgent(ctx, args.agentId);
    const rows = await ctx.db
      .query("schedules")
      .withIndex("by_agent", (q) => q.eq("agentId", args.agentId))
      .collect();
    return rows
      .sort((a, b) => a.nextRunAt - b.nextRunAt)
      .map((row) => ({ ...row, description: describeCadence(row.cadence) }));
  },
});

/** List every LIVE schedule of the authenticated user. */
export const listByUser = query({
  args: {},
  handler: async (ctx) => {
    const userId = await requireUserId(ctx);
    const rows = await ctx.db
      .query("schedules")
      .withIndex("by_user", (q) => q.eq("userId", String(userId)))
      .collect();
    const live: typeof rows = [];
    for (const row of rows) {
      // A schedule whose agent is gone is not live work and is not shown.
      const agent = await ctx.db.get(row.agentId);
      if (!agent || agent.userId !== String(userId)) continue;
      live.push(row);
    }
    return live
      .sort((a, b) => a.nextRunAt - b.nextRunAt)
      .map((row) => ({ ...row, description: describeCadence(row.cadence) }));
  },
});

/** Enable / disable a schedule without losing its history. */
export const setEnabled = mutation({
  args: { scheduleId: v.id("schedules"), enabled: v.boolean() },
  handler: async (ctx, args) => {
    const userId = await requireUserId(ctx);
    const row = await ctx.db.get(args.scheduleId);
    if (!row || !isOwned(row.userId, userId)) throw new Error("NOT_FOUND:Schedule not found.");
    const now = Date.now();
    await ctx.db.patch(args.scheduleId, {
      enabled: args.enabled,
      // Re-enabling never fires a missed occurrence: the next run is recomputed.
      nextRunAt: args.enabled ? nextRunAt(row.cadence, now) : row.nextRunAt,
      updatedAt: now,
    });
    return { enabled: args.enabled };
  },
});

/** Delete a schedule. */
export const remove = mutation({
  args: { scheduleId: v.id("schedules") },
  handler: async (ctx, args) => {
    const userId = await requireUserId(ctx);
    const row = await ctx.db.get(args.scheduleId);
    if (!row || !isOwned(row.userId, userId)) throw new Error("NOT_FOUND:Schedule not found.");
    await ctx.db.delete(args.scheduleId);
    return { deleted: true };
  },
});

/** Read one schedule (null for schedules the caller does not own). */
export const get = query({
  args: { scheduleId: v.id("schedules") },
  handler: async (ctx, args) => {
    const userId = await requireUserId(ctx);
    const row = await ctx.db.get(args.scheduleId);
    if (!row || !isOwned(row.userId, userId)) return null;
    return { ...row, description: describeCadence(row.cadence) };
  },
});

/**
 * Fire every due schedule — the cron entry point.
 *
 * Each occurrence is claimed inside this single mutation: `nextRunAt` is
 * advanced BEFORE the run is scheduled, so two concurrent ticks (or a retried
 * cron) can never fire the same occurrence twice. The work itself is handed to
 * the real runtime action.
 */
export const tick = internalMutation({
  args: { now: v.optional(v.number()), limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const now = args.now ?? Date.now();
    const due = await ctx.db
      .query("schedules")
      .withIndex("by_due", (q) => q.eq("enabled", true).lte("nextRunAt", now))
      .take(args.limit ?? 25);

    const fired: string[] = [];
    const skippedForQuota: string[] = [];
    for (const schedule of due) {
      const agent = await ctx.db.get(schedule.agentId);
      // Both ids come from stored rows, so a direct comparison is the whole
      // ownership check (the same rule isOwned applies to session callers).
      if (!agent || agent.userId !== schedule.userId) {
        // A schedule whose agent is gone must not fire (and must not pretend to).
        await ctx.db.patch(schedule._id, {
          enabled: false,
          lastError: "Agent no longer exists.",
          updatedAt: now,
        });
        continue;
      }

      // Per-account execution quota: the platform-wide `limit` above caps one
      // cron pass, but only a per-owner counter stops a single account from
      // consuming the whole scheduler capacity.
      const quota = await ctx.runMutation(internal.rateLimits.consumeInternal, {
        key: `scheduled-runs:${schedule.userId}`,
        limit: MAX_SCHEDULED_RUNS_PER_USER_PER_HOUR,
        windowMs: 60 * 60 * 1000,
      });
      if (!quota.allowed) {
        await ctx.db.patch(schedule._id, {
          lastStatus: "skipped",
          lastError: `RATE_LIMIT_EXCEEDED: ${MAX_SCHEDULED_RUNS_PER_USER_PER_HOUR} scheduled runs per hour reached; this occurrence was skipped.`,
          updatedAt: now,
        });
        skippedForQuota.push(String(schedule._id));
        continue;
      }

      await ctx.db.patch(schedule._id, {
        nextRunAt: nextRunAt(schedule.cadence, now),
        lastRunAt: now,
        runCount: schedule.runCount + 1,
        lastStatus: "queued",
        lastError: undefined,
        updatedAt: now,
      });
      await ctx.scheduler.runAfter(0, internal.runtime.runForSchedule, {
        scheduleId: schedule._id,
        agentId: schedule.agentId,
        // PINNED: the version the schedule was created against. Using the
        // agent's CURRENT version here would silently re-point a schedule at
        // code nobody deployed to it (editing an agent must not move
        // Production, and the scheduler is production).
        agentVersion: schedule.agentVersion,
        ownerId: schedule.userId,
        mode: schedule.mode,
        input: schedule.input,
      });
      fired.push(String(schedule._id));
    }

    return {
      fired: fired.length,
      scheduleIds: fired,
      skippedForQuota: skippedForQuota.length,
      at: now,
      minCadenceMinutes: minCadenceMinutes(),
    };
  },
});

/** Record the outcome of a scheduled run back onto the schedule. */
export const recordRun = internalMutation({
  args: {
    userId: v.string(),
    scheduleId: v.id("schedules"),
    status: v.string(),
    executionId: v.optional(v.id("executions")),
    error: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const schedule = await ctx.db.get(args.scheduleId);
    if (!schedule) throw new Error("NOT_FOUND:Schedule not found.");
    if (schedule.userId !== args.userId) {
      throw new Error("NOT_FOUND:Schedule not found.");
    }
    await ctx.db.patch(args.scheduleId, {
      lastStatus: args.status,
      lastExecutionId: args.executionId,
      lastError: args.error,
      updatedAt: Date.now(),
    });
  },
});
