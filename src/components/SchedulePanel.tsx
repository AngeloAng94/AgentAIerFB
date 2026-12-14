import { useEffect, useState } from "react";
import { useMutation, useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { toast } from "sonner";
import { CalendarClock, Loader2, Pause, Play, Plus, Trash2 } from "lucide-react";
import type { Id } from "@/convex/_generated/dataModel";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { useSafeAction } from "@/hooks/use-safe-action";
import {
  SCHEDULE_SWEEP_INTERVAL_MINUTES,
  supportedCadenceOptions,
  type CadenceOption,
} from "@/lib/agent/schedulerPolicy";

/**
 * Schedules — the REAL scheduler surface of an agent.
 *
 * Everything shown here is a persisted schedule that a Convex cron
 * (`convex/crons.ts`) really fires: when the next run is due, the same AgentAIer
 * runtime executes the agent, pinned to the version recorded on the schedule.
 * There is no UI-only timer and no "configured but inactive" state.
 *
 * The cadence choices are DERIVED from the scheduler policy
 * (`supportedCadenceOptions`), never hardcoded: the audit found the UI offering
 * "Every 5 minutes" while the backend refuses anything below its minimum
 * cadence (FSA-11). The sweep text is likewise derived from the one constant the
 * cron itself uses.
 */

/** The cadence choices the product really accepts (floor enforced by policy). */
const CADENCES: CadenceOption[] = supportedCadenceOptions();

const statusStyle: Record<string, string> = {
  completed: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
  queued: "bg-sky-500/10 text-sky-600 dark:text-sky-400",
  waiting_approval: "bg-amber-500/10 text-amber-600 dark:text-amber-400",
  failed: "bg-destructive/10 text-destructive",
};

/**
 * Current time, kept OUT of the render phase (the clock is client state, not a
 * render-time call) and refreshed once a minute so "in 12 min" stays honest.
 * Null until the first tick, so the panel falls back to absolute timestamps.
 */
function useClock(intervalMs = 60_000): number | null {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    const tick = () => setNow(Date.now());
    // The first tick is deferred, so the effect never sets state synchronously.
    const first = setTimeout(tick, 0);
    const id = setInterval(tick, intervalMs);
    return () => {
      clearTimeout(first);
      clearInterval(id);
    };
  }, [intervalMs]);
  return now;
}

/** Compact relative time for the next run (the only clock the UI shows). */
function describeWhen(at: number, now: number): string {
  const diff = at - now;
  if (diff <= 0) return "due now";
  const minutes = Math.round(diff / 60_000);
  if (minutes < 60) return `in ${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `in ${hours} h`;
  return `in ${Math.round(hours / 24)} d`;
}

function stamp(at?: number): string {
  if (!at) return "never";
  return new Date(at).toLocaleString();
}

export function SchedulePanel({ agentId }: { agentId: Id<"agents"> }) {
  const schedules = useQuery(api.schedules.listByAgent, { agentId });
  const createSchedule = useMutation(api.schedules.create);
  const setEnabled = useMutation(api.schedules.setEnabled);
  const removeSchedule = useMutation(api.schedules.remove);

  const [name, setName] = useState("Scheduled run");
  const [input, setInput] = useState("");
  const [cadenceKey, setCadenceKey] = useState(CADENCES[0].key);
  const [mode, setMode] = useState<"demo" | "live">("demo");
  const [confirmDeleteId, setConfirmDeleteId] = useState<Id<"schedules"> | null>(null);
  const [togglingId, setTogglingId] = useState<Id<"schedules"> | null>(null);
  const now = useClock();

  const createAction = useSafeAction();
  const toggleAction = useSafeAction();
  const deleteAction = useSafeAction();

  async function handleCreate() {
    const cadence = CADENCES.find((c) => c.key === cadenceKey)?.cadence ?? CADENCES[0].cadence;
    if (input.trim() === "") {
      toast.error("Provide the task this schedule should run.");
      return;
    }
    await createAction.run(() => createSchedule({ agentId, name, cadence, input, mode }), {
      successMessage: "Schedule created — the cron will run this agent when it is due.",
    });
  }

  async function handleToggle(scheduleId: Id<"schedules">, enabled: boolean) {
    setTogglingId(scheduleId);
    // `useSafeAction` catches and surfaces the failure (toast + inline error),
    // so a refused toggle can never be silently swallowed (FSA-09).
    await toggleAction.run(() => setEnabled({ scheduleId, enabled }), {
      successMessage: enabled ? "Schedule enabled." : "Schedule paused.",
      silentError: true,
    });
    setTogglingId(null);
  }

  async function handleConfirmDelete() {
    const scheduleId = confirmDeleteId;
    if (!scheduleId) return;
    const result = await deleteAction.run(() => removeSchedule({ scheduleId }), {
      successMessage: "Schedule deleted.",
      silentError: true,
    });
    // Keep the dialog open on failure so the error stays in context.
    if (result.ok) setConfirmDeleteId(null);
  }

  const inputClass =
    "w-full rounded-xl border border-border bg-background px-3.5 py-2.5 text-sm placeholder:text-muted-foreground/50 focus:border-primary/50 focus:outline-none focus:ring-2 focus:ring-primary/20";

  return (
    <div className="mt-6 space-y-4">
      <div className="rounded-2xl border border-border bg-card p-4">
        <div className="flex items-center gap-2">
          <CalendarClock className="h-4 w-4 text-primary" />
          <h3 className="text-sm font-semibold">New schedule</h3>
        </div>
        <p className="mt-1 text-xs text-muted-foreground">
          The scheduler runs on the server: a cron sweeps due schedules every{" "}
          {SCHEDULE_SWEEP_INTERVAL_MINUTES} minutes and executes this agent through the same runtime
          the Test Lab uses — pinned to the version published when the schedule is created. The
          fastest supported cadence is {CADENCES[0].label.toLowerCase()}.
        </p>

        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          <label className="space-y-1.5">
            <span className="text-xs font-medium text-muted-foreground">Name</span>
            <input value={name} onChange={(e) => setName(e.target.value)} className={inputClass} />
          </label>
          <label className="space-y-1.5">
            <span className="text-xs font-medium text-muted-foreground">Cadence</span>
            <select
              value={cadenceKey}
              onChange={(e) => setCadenceKey(e.target.value)}
              className={inputClass}
            >
              {CADENCES.map((option) => (
                <option key={option.key} value={option.key}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          <label className="space-y-1.5">
            <span className="text-xs font-medium text-muted-foreground">Run mode</span>
            <select
              value={mode}
              onChange={(e) => setMode(e.target.value as "demo" | "live")}
              className={inputClass}
            >
              <option value="demo">Demo Mode</option>
              <option value="live">Live Mode</option>
            </select>
          </label>
          <label className="space-y-1.5 sm:col-span-2">
            <span className="text-xs font-medium text-muted-foreground">Task</span>
            <textarea
              value={input}
              onChange={(e) => setInput(e.target.value)}
              rows={2}
              placeholder="What should this agent do on every run?"
              className={`${inputClass} resize-none`}
            />
          </label>
        </div>

        {mode === "live" && (
          <p className="mt-3 rounded-xl bg-amber-500/10 p-3 text-xs text-amber-700 dark:text-amber-400">
            Live Mode runs need a provider key in Settings. Without one, each scheduled run fails
            with an explicit <span className="font-mono">LLM_NOT_CONFIGURED</span> error — it never
            silently falls back to Demo Mode.
          </p>
        )}

        <button
          onClick={handleCreate}
          disabled={createAction.busy}
          className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-2 text-xs font-medium text-primary-foreground transition-all hover:bg-primary/90 disabled:opacity-60"
        >
          {createAction.busy ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Plus className="h-3.5 w-3.5" />
          )}
          Schedule
        </button>
      </div>

      {schedules === undefined && (
        <p className="text-xs text-muted-foreground">Loading schedules…</p>
      )}

      {schedules?.length === 0 && (
        <p className="rounded-2xl border border-dashed border-border p-4 text-xs text-muted-foreground">
          No schedules yet. Create one above, or let the agent create one itself by calling the
          Scheduler tool in Live Mode.
        </p>
      )}

      {schedules?.map((schedule) => (
        <div key={schedule._id} className="rounded-2xl border border-border bg-card p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span
                className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                  schedule.enabled
                    ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                    : "bg-muted text-muted-foreground"
                }`}
              >
                {schedule.enabled ? "Enabled" : "Disabled"}
              </span>
              <p className="text-sm font-semibold">{schedule.name}</p>
            </div>
            <div className="flex items-center gap-2">
              <button
                onClick={() => handleToggle(schedule._id, !schedule.enabled)}
                disabled={toggleAction.busy}
                aria-label={schedule.enabled ? "Pause schedule" : "Enable schedule"}
                className="inline-flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-1 text-[11px] font-medium transition-colors hover:bg-accent disabled:opacity-50"
              >
                {togglingId === schedule._id ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : schedule.enabled ? (
                  <Pause className="h-3 w-3" />
                ) : (
                  <Play className="h-3 w-3" />
                )}
                {schedule.enabled ? "Disable" : "Enable"}
              </button>
              <button
                onClick={() => {
                  deleteAction.clearError();
                  setConfirmDeleteId(schedule._id);
                }}
                disabled={toggleAction.busy || deleteAction.busy}
                aria-label={`Delete schedule ${schedule.name}`}
                title="Delete schedule"
                className="rounded-lg px-2 py-1 text-[11px] font-medium text-destructive transition-colors hover:bg-destructive/10 disabled:opacity-50"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          <div className="mt-3 grid gap-2 text-xs sm:grid-cols-2">
            <p className="text-muted-foreground">
              Cadence: <span className="text-foreground">{schedule.description}</span>
            </p>
            <p className="text-muted-foreground">
              Next run:{" "}
              <span className="text-foreground">
                {schedule.enabled
                  ? now === null
                    ? "scheduled"
                    : describeWhen(schedule.nextRunAt, now)
                  : "paused"}
              </span>{" "}
              <span className="text-muted-foreground/70">({stamp(schedule.nextRunAt)})</span>
            </p>
            <p className="text-muted-foreground">
              Runs: <span className="text-foreground">{schedule.runCount}</span> · pinned to{" "}
              <span className="text-foreground">v{schedule.agentVersion}</span> ·{" "}
              <span className="text-foreground">{schedule.mode}</span> mode
            </p>
            <p className="flex flex-wrap items-center gap-2 text-muted-foreground">
              Last run: <span className="text-foreground">{stamp(schedule.lastRunAt)}</span>
              {schedule.lastStatus && (
                <span
                  className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                    statusStyle[schedule.lastStatus] ?? "bg-muted text-muted-foreground"
                  }`}
                >
                  <Play className="h-2.5 w-2.5" />
                  {schedule.lastStatus}
                </span>
              )}
            </p>
          </div>

          <p className="mt-3 rounded-xl bg-muted/40 p-3 text-xs leading-relaxed">
            <span className="font-medium">Task: </span>
            {schedule.input}
          </p>

          {schedule.lastError && (
            <p className="mt-2 rounded-xl bg-destructive/10 p-3 text-xs text-destructive">
              {schedule.lastError}
            </p>
          )}
        </div>
      ))}

      {/* Visible inline errors for the toggle path (the delete path uses the dialog). */}
      {toggleAction.error && (
        <p className="rounded-xl bg-destructive/10 p-3 text-xs text-destructive">
          {toggleAction.error}
        </p>
      )}

      <ConfirmDialog
        open={confirmDeleteId !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmDeleteId(null);
        }}
        title="Delete this schedule?"
        description="The cron will stop firing this schedule. This cannot be undone."
        confirmLabel="Delete schedule"
        destructive
        busy={deleteAction.busy}
        onConfirm={handleConfirmDelete}
      />
      {deleteAction.error && confirmDeleteId !== null && (
        <p className="rounded-xl bg-destructive/10 p-3 text-xs text-destructive">
          {deleteAction.error}
        </p>
      )}
    </div>
  );
}
