import { useCallback, useMemo, useState } from "react";
import { useQuery, useAction } from "convex/react";
import { api } from "@/convex/_generated/api";
import { useParams, useNavigate, useSearchParams } from "react-router";
import { motion, AnimatePresence } from "framer-motion";
import {
  AlertTriangle,
  ArrowLeft,
  Ban,
  Bot,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Eye,
  FlaskConical,
  Loader2,
  MessageSquare,
  Play,
  Timer,
  Wrench,
  XCircle,
  Zap,
} from "lucide-react";
import { AppSidebar } from "@/components/AppSidebar";
import { AgentNotFound } from "@/components/AgentNotFound";
import { useLanguage } from "@/lib/i18n";
import { useSafeAction } from "@/hooks/use-safe-action";
import { isAgentIdLike } from "@/lib/agent/agentRoute";
import { actionForCode, parseErrorChain, type AgentErrorCode } from "@/lib/agent/errors";
import type { Id } from "@/convex/_generated/dataModel";

type ErrorAction = "open-ai-settings" | "configure-tool" | "retry" | "approve" | "none";

/** One persisted execution step (the event trace stored in Convex). */
interface TraceStep {
  _id: string;
  order: number;
  type: string;
  name: string;
  status: string;
  output?: unknown;
  toolCall?: {
    toolId: string;
    toolName: string;
    input: unknown;
    output: unknown;
    durationMs?: number;
  };
  requiresApproval: boolean;
  approved?: boolean;
  duration?: number;
}

/** One required tool with its readiness (from the preflight query). */
interface ReadinessTool {
  toolId: string;
  toolName: string;
  status: "ready" | "not-found" | "not-enabled" | "not-configured";
  workflowSteps: string[];
  reason: string;
  requiredConfiguration: string[];
  resolvedBy: "declared" | "auto";
}

/** Agent readiness preflight: the same pipeline the runtime will run. */
interface Readiness {
  ok: boolean;
  mode: "demo" | "live";
  errorCode: string | null;
  errors: string[];
  requiredTools: ReadinessTool[];
  autoEnabled: string[];
  issues: Array<{
    severity: string;
    code: string;
    message: string;
    toolId: string | null;
    workflowStep: string | null;
    requiredConfiguration: string[];
  }>;
  boundTools: string[];
}

function asText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export default function TestLab() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { t } = useLanguage();

  // Start-then-subscribe (FSA-10): the run is started and its id returned
  // immediately, so the persisted execution is observed live and can be
  // cancelled while it is running.
  const startExecution = useAction(api.runtime.startExecution);
  const resumeAfterApproval = useAction(api.runtime.resumeAfterApproval);
  const cancelExecution = useAction(api.runtime.cancelExecution);
  const cancelSafe = useSafeAction();

  // ── Route guard (FSA-05) ──
  // A malformed id never reaches a Convex argument validator, and the dependent
  // queries only run when the agent really exists.
  const validAgentId = isAgentIdLike(id);
  const agentId = validAgentId ? (id as Id<"agents">) : undefined;
  const agent = useQuery(api.agents.get, agentId ? { agentId } : "skip");
  const agentReady = !!agent;
  const history = useQuery(
    api.executions.listByAgent,
    agentReady && agentId ? { agentId } : "skip",
  );
  // Reactive readiness: tool dependency resolution runs before anything is
  // executed, so the lab can say exactly why an agent cannot run yet.
  const readiness = useQuery(
    api.preflight.check,
    agentReady && agentId ? { agentId } : "skip",
  ) as unknown as Readiness | null | undefined;

  const [testInput, setTestInput] = useState("");
  const [isRunning, setIsRunning] = useState(false);
  const [isDeciding, setIsDeciding] = useState(false);
  // The approval notification carries a deep link (`/agent/:id/test?execution=…`),
  // so the human who was notified lands on the paused run and can decide it.
  const [searchParams] = useSearchParams();
  const linkedExecutionId = searchParams.get("execution");
  const [executionId, setExecutionId] = useState<string | null>(null);
  const activeExecutionId = executionId ?? linkedExecutionId;
  const [error, setError] = useState<{
    code: string;
    /** Machine-readable engine code (SPEC_INVALID, TOOL_NOT_ENABLED, …). */
    rawCode: string;
    message: string;
    action?: ErrorAction;
  } | null>(null);
  const [expandedSteps, setExpandedSteps] = useState<Set<number>>(new Set());

  // Reactive read of the persisted execution: it survives refresh and restarts.
  const execution = useQuery(
    api.executions.get,
    activeExecutionId ? { executionId: activeExecutionId as never } : "skip",
  );

  const steps = useMemo<TraceStep[]>(
    () =>
      ((execution?.steps ?? []) as unknown as TraceStep[])
        .slice()
        .sort((a, b) => a.order - b.order),
    [execution],
  );

  const toggleStep = (index: number) => {
    setExpandedSteps((prev) => {
      const next = new Set(prev);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  };

  /**
   * Maps every engine error code to an explicit, localized title plus the next
   * action the user can take. Never renders a stack trace.
   */
  const friendlyError = useCallback(
    (raw: string): { code: string; rawCode: string; message: string; action?: ErrorAction } => {
      const { code, message } = parseErrorChain(raw);
      const titles: Record<AgentErrorCode, string> = {
        AUTH_REQUIRED: t.lab.errAuthRequiredTitle,
        NOT_FOUND: t.lab.errNotFoundTitle,
        LLM_AUTH: t.lab.errAuthTitle,
        LLM_NOT_CONFIGURED: t.lab.errConfigTitle,
        LLM_RATE_LIMIT: t.lab.errRateLimitTitle,
        LLM_TIMEOUT: t.lab.errTimeoutTitle,
        LLM_NETWORK: t.lab.errNetworkTitle,
        LLM_SERVER_ERROR: t.lab.errNetworkTitle,
        LLM_BAD_RESPONSE: t.lab.errBadResponseTitle,
        LLM_KEY_INVALID_FORMAT: t.lab.errKeyFormatTitle,
        SPEC_INVALID: t.lab.errSpecTitle,
        TOOL_NOT_FOUND: t.lab.errToolNotFoundTitle,
        TOOL_NOT_ENABLED: t.lab.errToolNotEnabledTitle,
        TOOL_NOT_CONFIGURED: t.lab.errToolNotConfiguredTitle,
        TOOL_NOT_AUTHORIZED: t.lab.errToolNotAuthorizedTitle,
        TOOL_NOT_EXECUTABLE: t.lab.errToolNotAuthorizedTitle,
        TOOL_FAILED: t.lab.errToolFailedTitle,
        TOOL_EXECUTION_FAILED: t.lab.errToolExecutionFailedTitle,
        TOOL_TIMEOUT: t.lab.errToolTimeoutTitle,
        EXECUTION_TIMEOUT: t.lab.errExecTimeoutTitle,
        EXECUTION_CANCELLED: t.lab.errCancelledTitle,
        EXECUTION_ERROR: t.lab.errGenericTitle,
        MAX_ITERATIONS: t.lab.errMaxIterationsTitle,
        INPUT_REQUIRED: t.lab.errInputRequiredTitle,
        APPROVAL_REQUIRED: t.lab.approvalTitle,
        APPROVAL_REJECTED: t.lab.errCancelledTitle,
        KNOWLEDGE_ERROR: t.lab.errKnowledgeTitle,
      };
      const detail =
        code === "LLM_AUTH" && !message
          ? t.lab.errAuthDetail
          : code === "LLM_NOT_CONFIGURED" && !message
            ? t.lab.errConfigDetail
            : message;
      return {
        code: titles[code] ?? t.lab.errGenericTitle,
        rawCode: code,
        message: detail,
        action: actionForCode(code),
      };
    },
    [t],
  );

  /** Readiness label for a required tool (Test Lab preflight panel). */
  const readinessStatusLabel = (value: ReadinessTool["status"]): string => {
    switch (value) {
      case "ready":
        return t.lab.readinessStatusReady;
      case "not-found":
        return t.lab.readinessStatusNotFound;
      case "not-enabled":
        return t.lab.readinessStatusNotEnabled;
      case "not-configured":
        return t.lab.readinessStatusNotConfigured;
      default:
        return value;
    }
  };

  const handleRunTest = useCallback(async () => {
    if (!testInput.trim() || !agentId) return;
    setIsRunning(true);
    setError(null);
    setExecutionId(null);
    setExpandedSteps(new Set());

    try {
      // The runtime persists the whole run: input, steps, tools, approvals, output, tokens.
      // The id comes back as soon as the record exists — the subscription below
      // then shows the real status and the steps as they are persisted.
      const started = await startExecution({ agentId, input: testInput });
      setExecutionId(String(started.executionId));
    } catch (err) {
      setError(friendlyError(err instanceof Error ? err.message : String(err)));
    } finally {
      setIsRunning(false);
    }
  }, [testInput, agentId, startExecution, friendlyError]);

  const handleApproval = useCallback(
    async (approved: boolean) => {
      if (!activeExecutionId) return;
      setIsDeciding(true);
      setError(null);
      try {
        await resumeAfterApproval({ executionId: activeExecutionId as never, approved });
      } catch (err) {
        setError(friendlyError(err instanceof Error ? err.message : String(err)));
      } finally {
        setIsDeciding(false);
      }
    },
    [activeExecutionId, resumeAfterApproval, friendlyError],
  );

  const handleCancel = useCallback(async () => {
    if (!activeExecutionId) return;
    const result = await cancelSafe.run(
      () => cancelExecution({ executionId: activeExecutionId as Id<"executions"> }),
      { successMessage: "Cancellation requested — the run stops at its next checkpoint." },
    );
    if (!result.ok) setError(friendlyError(result.error));
  }, [activeExecutionId, cancelExecution, cancelSafe, friendlyError]);

  if (!validAgentId) {
    return <AgentNotFound kind="VALIDATION_ERROR" />;
  }

  if (agent === undefined) {
    return (
      <div className="min-h-screen bg-background">
        <AppSidebar />
        <main className="ml-64 flex min-h-screen items-center justify-center">
          <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
        </main>
      </div>
    );
  }

  if (!agent) {
    // A deleted agent (stale tab, old approval deep link, Back after delete) is
    // a controlled state — never the root error boundary.
    return <AgentNotFound kind="NOT_FOUND" />;
  }

  const status = execution ? String(execution.status) : null;
  const mode = execution ? String(execution.mode) : null;
  const toolCallCount = steps.filter((s) => s.type === "tool_call").length;

  const statusLabel = (value: string): string => {
    switch (value) {
      case "queued":
        return t.lab.statusQueued;
      case "running":
        return t.lab.statusRunning;
      case "waiting_approval":
        return t.lab.statusWaiting;
      case "completed":
        return t.lab.statusCompleted;
      case "failed":
        return t.lab.statusFailed;
      case "cancelled":
        return t.lab.statusCancelled;
      default:
        return value;
    }
  };

  const statusTone = (value: string): string => {
    switch (value) {
      case "completed":
        return "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400";
      case "failed":
        return "bg-destructive/10 text-destructive";
      case "waiting_approval":
        return "bg-amber-500/10 text-amber-600 dark:text-amber-400";
      case "cancelled":
        return "bg-muted text-muted-foreground";
      default:
        return "bg-primary/10 text-primary";
    }
  };

  return (
    <div className="min-h-screen bg-background">
      <AppSidebar />
      <main className="ml-64 min-h-screen">
        <div className="mx-auto max-w-4xl px-8 py-10">
          <motion.button
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            onClick={() => navigate(`/agent/${id}`)}
            className="mb-6 flex items-center gap-2 text-sm text-muted-foreground transition-colors hover:text-foreground"
          >
            <ArrowLeft className="h-4 w-4" />
            {t.lab.back}
          </motion.button>

          {/* Header */}
          <motion.div initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }}>
            <div className="mb-3 flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-2 rounded-full bg-primary/10 px-3 py-1 text-xs font-medium text-primary">
                <FlaskConical className="h-3.5 w-3.5" />
                {t.lab.badge}
              </span>
              {mode && (
                <span
                  className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium ${
                    mode === "live"
                      ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                      : "bg-muted text-muted-foreground"
                  }`}
                >
                  <Eye className="h-3 w-3" />
                  {mode === "live" ? t.lab.modeLive : t.lab.modeDemo}
                </span>
              )}
            </div>
            <h1 className="text-2xl font-bold tracking-tight">{agent.name}</h1>
            <p className="mt-1 text-sm text-muted-foreground">{t.lab.subtitle}</p>
          </motion.div>

          {/* Test input */}
          <motion.div
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.1 }}
            className="mt-8 rounded-2xl border border-border/60 bg-card p-6"
          >
            <label className="mb-3 block text-sm font-medium">{t.lab.testInput}</label>
            <textarea
              value={testInput}
              onChange={(e) => setTestInput(e.target.value)}
              placeholder={t.lab.placeholder}
              rows={4}
              className="w-full resize-none rounded-xl border border-border bg-background px-4 py-3 text-sm leading-relaxed placeholder:text-muted-foreground/50 focus:border-primary/50 focus:outline-none focus:ring-2 focus:ring-primary/20"
              disabled={isRunning}
            />

            {error && (
              <div className="mt-3 rounded-lg bg-destructive/10 p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-xs font-semibold text-destructive">{error.code}</p>
                  {error.code !== error.rawCode && (
                    <span className="rounded-full bg-destructive/15 px-2 py-0.5 font-mono text-[10px] text-destructive/80">
                      {error.rawCode}
                    </span>
                  )}
                </div>
                <p className="mt-0.5 text-xs text-destructive/90">{error.message}</p>
                {error.action === "open-ai-settings" && (
                  <button
                    onClick={() => navigate("/settings")}
                    className="mt-2 text-xs font-semibold text-primary underline underline-offset-2 hover:text-primary/80"
                  >
                    {t.lab.openAiSettings}
                  </button>
                )}
                {error.action === "configure-tool" && (
                  // This build has no per-tool configuration screen, so the app
                  // must not send the user to a dead end promising one (FSA-06).
                  <div className="mt-2 space-y-1.5">
                    <p className="text-[11px] leading-relaxed text-muted-foreground">
                      {t.lab.toolConfigUnavailable}
                    </p>
                    <button
                      onClick={() => navigate(`/agent/${id}`)}
                      className="text-xs font-semibold text-primary underline underline-offset-2 hover:text-primary/80"
                    >
                      {t.lab.openSpecification}
                    </button>
                  </div>
                )}
                {error.action === "retry" && (
                  <button
                    onClick={handleRunTest}
                    className="mt-2 text-xs font-semibold text-primary underline underline-offset-2 hover:text-primary/80"
                  >
                    {t.lab.runIt}
                  </button>
                )}
              </div>
            )}

            <div className="mt-4 flex items-center justify-between gap-4">
              <p className="text-xs text-muted-foreground/60">
                {t.lab.agentLabel(agent.name, agent.toolIds.length)}
              </p>
              <div className="flex items-center gap-2">
                {status && !["completed", "failed", "cancelled"].includes(status) && (
                  <button
                    onClick={handleCancel}
                    disabled={cancelSafe.busy}
                    className="inline-flex items-center gap-2 rounded-xl border border-border px-3 py-2 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
                  >
                    {cancelSafe.busy ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Ban className="h-3.5 w-3.5" />
                    )}
                    {t.lab.cancel}
                  </button>
                )}
                <button
                  onClick={handleRunTest}
                  disabled={!testInput.trim() || isRunning || readiness?.ok === false}
                  className="inline-flex items-center gap-2 rounded-xl bg-primary px-5 py-2.5 text-sm font-semibold text-primary-foreground transition-all hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {isRunning ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      {t.lab.thinking}
                    </>
                  ) : (
                    <>
                      <Play className="h-4 w-4" />
                      {t.lab.runIt}
                    </>
                  )}
                </button>
              </div>
            </div>
          </motion.div>

          {/* Readiness: required tools + what has to be configured first */}
          {readiness && (
            <motion.div
              initial={{ opacity: 0, y: 12 }}
              animate={{ opacity: 1, y: 0 }}
              className={`mt-4 rounded-2xl border p-5 ${
                readiness.ok
                  ? "border-emerald-500/25 bg-emerald-500/[0.04]"
                  : "border-amber-500/30 bg-amber-500/[0.06]"
              }`}
            >
              <div className="flex flex-wrap items-center gap-2">
                {readiness.ok ? (
                  <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                ) : (
                  <AlertTriangle className="h-4 w-4 text-amber-600 dark:text-amber-400" />
                )}
                <h3
                  className={`text-sm font-semibold ${
                    readiness.ok ? "text-emerald-700 dark:text-emerald-400" : "text-amber-700 dark:text-amber-400"
                  }`}
                >
                  {readiness.ok ? t.lab.readinessReady : t.lab.readinessBlocked}
                </h3>
                <span
                  className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium ${
                    readiness.mode === "live"
                      ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                      : "bg-muted text-muted-foreground"
                  }`}
                >
                  {readiness.mode === "live" ? t.lab.modeLive : t.lab.modeDemo}
                </span>
              </div>

              {readiness.requiredTools.length > 0 && (
                <div className="mt-3">
                  <p className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground/70">
                    {t.lab.readinessRequiredTools}
                  </p>
                  <div className="mt-2 space-y-1.5">
                    {readiness.requiredTools.map((tool) => (
                      <div key={tool.toolId} className="flex flex-wrap items-center gap-2 text-xs">
                        {tool.status === "ready" ? (
                          <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                        ) : (
                          <AlertTriangle className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400" />
                        )}
                        <span className="font-medium">{tool.toolName}</span>
                        <span className="font-mono text-[10px] text-muted-foreground/70">
                          {tool.toolId}
                        </span>
                        <span
                          className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                            tool.status === "ready"
                              ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                              : "bg-amber-500/15 text-amber-700 dark:text-amber-400"
                          }`}
                        >
                          {readinessStatusLabel(tool.status)}
                        </span>
                        {tool.workflowSteps.length > 0 && (
                          <span className="text-[10px] text-muted-foreground/60">
                            {tool.workflowSteps.join(", ")}
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {readiness.autoEnabled.length > 0 && (
                <p className="mt-3 text-xs text-muted-foreground">
                  {t.lab.readinessAutoEnabled(readiness.autoEnabled.join(", "))}
                </p>
              )}

              {!readiness.ok && (
                <div className="mt-3 space-y-1">
                  {readiness.errors.map((message, index) => (
                    <p key={index} className="text-xs text-amber-700 dark:text-amber-400/90">
                      {message}
                    </p>
                  ))}
                  {/* Truthful next step (FSA-06): the tool registry is
                      read-only in this build, so the actionable choice is to
                      change the agent's specification, not to "configure" here. */}
                  <p className="pt-1 text-[11px] leading-relaxed text-amber-800 dark:text-amber-300/90">
                    {t.lab.toolConfigUnavailable}
                  </p>
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <button
                      onClick={() => navigate(`/agent/${id}`)}
                      className="inline-flex items-center gap-2 rounded-lg bg-amber-600 px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-amber-700"
                    >
                      <Wrench className="h-3.5 w-3.5" />
                      {t.lab.openSpecification}
                    </button>
                    <button
                      onClick={() => navigate("/tools")}
                      className="inline-flex items-center gap-2 rounded-lg border border-amber-600/40 px-3.5 py-2 text-xs font-semibold text-amber-700 dark:text-amber-400 transition-colors hover:bg-amber-500/10"
                    >
                      {t.lab.viewToolRegistry}
                    </button>
                  </div>
                </div>
              )}

              {readiness.ok && (
                <p className="mt-2 text-xs text-emerald-700 dark:text-emerald-400/80">
                  {readiness.mode === "live" ? t.lab.readinessLiveReady : t.lab.readinessDemoReady}
                </p>
              )}
            </motion.div>
          )}

          {/* Approval gate */}
          <AnimatePresence>
            {status === "waiting_approval" && (
              <motion.div
                initial={{ opacity: 0, y: 12 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -12 }}
                className="mt-6 rounded-2xl border border-amber-500/30 bg-amber-500/[0.06] p-5"
              >
                <div className="flex items-start gap-3">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
                  <div className="flex-1">
                    <h3 className="text-sm font-semibold text-amber-700 dark:text-amber-400">{t.lab.approvalTitle}</h3>
                    <p className="mt-1 text-xs text-amber-700 dark:text-amber-400/80">{t.lab.approvalDesc}</p>
                    <div className="mt-3 flex items-center gap-2">
                      <button
                        onClick={() => handleApproval(true)}
                        disabled={isDeciding}
                        className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-emerald-700 disabled:opacity-50"
                      >
                        {isDeciding ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Check className="h-3.5 w-3.5" />
                        )}
                        {t.lab.approve}
                      </button>
                      <button
                        onClick={() => handleApproval(false)}
                        disabled={isDeciding}
                        className="inline-flex items-center gap-2 rounded-lg border border-amber-600/30 px-3.5 py-2 text-xs font-semibold text-amber-700 dark:text-amber-400 transition-colors hover:bg-amber-500/10 disabled:opacity-50"
                      >
                        <XCircle className="h-3.5 w-3.5" />
                        {t.lab.reject}
                      </button>
                    </div>
                  </div>
                </div>
              </motion.div>
            )}
          </AnimatePresence>

          {/* Execution detail */}
          <AnimatePresence>
            {(isRunning || execution) && (
              <motion.div
                initial={{ opacity: 0, y: 16 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -16 }}
                className="mt-8 space-y-4"
              >
                {/* Stats */}
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
                  <div className="rounded-xl border border-border/60 bg-card p-4 text-center">
                    <Timer className="mx-auto h-4 w-4 text-muted-foreground/60" />
                    <p className="mt-1 text-lg font-bold">
                      {execution?.duration ? `${(execution.duration / 1000).toFixed(1)}s` : "—"}
                    </p>
                    <p className="text-[10px] text-muted-foreground/60">{t.lab.duration}</p>
                  </div>
                  <div className="rounded-xl border border-border/60 bg-card p-4 text-center">
                    <p className="mt-1 text-lg font-bold">
                      {execution?.tokenUsage?.total?.toLocaleString() ?? "—"}
                    </p>
                    <p className="text-[10px] text-muted-foreground/60">{t.lab.tokens}</p>
                  </div>
                  <div className="rounded-xl border border-border/60 bg-card p-4 text-center">
                    <Wrench className="mx-auto h-4 w-4 text-muted-foreground/60" />
                    <p className="mt-1 text-lg font-bold">{toolCallCount}</p>
                    <p className="text-[10px] text-muted-foreground/60">{t.lab.toolCalls}</p>
                  </div>
                  <div className="rounded-xl border border-border/60 bg-card p-4 text-center">
                    <CheckCircle2 className="mx-auto h-4 w-4 text-muted-foreground/60" />
                    <p className="mt-1 text-lg font-bold">{steps.length}</p>
                    <p className="text-[10px] text-muted-foreground/60">{t.lab.steps}</p>
                  </div>
                  <div className="rounded-xl border border-border/60 bg-card p-4 text-center">
                    <Clock className="mx-auto h-4 w-4 text-muted-foreground/60" />
                    <p className="mt-2 text-xs font-semibold">
                      <span
                        className={`rounded-full px-2 py-1 ${
                          status ? statusTone(status) : "bg-muted text-muted-foreground"
                        }`}
                      >
                        {status ? statusLabel(status) : t.lab.statusRunning}
                      </span>
                    </p>
                    <p className="mt-1 text-[10px] text-muted-foreground/60">{t.lab.statusLabel}</p>
                  </div>
                </div>

                {/* Execution trace */}
                <div className="rounded-xl border border-border/60 bg-card p-5">
                  <div className="mb-4 flex items-center gap-2">
                    <Bot className="h-4 w-4 text-primary" />
                    <h3 className="text-sm font-semibold">{t.lab.trace}</h3>
                  </div>

                  {isRunning && steps.length === 0 && (
                    <div className="space-y-3">
                      {[1, 2, 3].map((i) => (
                        <div key={i} className="flex items-center gap-3">
                          <Loader2 className="h-4 w-4 animate-spin text-primary" />
                          <div className="h-4 w-48 animate-pulse rounded bg-muted" />
                        </div>
                      ))}
                    </div>
                  )}

                  {!isRunning && steps.length === 0 && (
                    <p className="text-sm text-muted-foreground/60">{t.lab.noSteps}</p>
                  )}

                  <div className="space-y-0">
                    {steps.map((step, i) => {
                      const isOpen = expandedSteps.has(i);
                      const stepOutput = asText(step.output);
                      const toolInput = step.toolCall ? asText(step.toolCall.input) : "";
                      return (
                        <div key={step._id}>
                          <button
                            onClick={() => toggleStep(i)}
                            className="flex w-full items-center gap-3 rounded-lg p-3 text-left transition-colors hover:bg-muted/50"
                          >
                            {isOpen ? (
                              <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" />
                            ) : (
                              <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
                            )}

                            {step.type === "tool_call" ? (
                              <Wrench className="h-4 w-4 shrink-0 text-primary" />
                            ) : step.type === "approval" ? (
                              <AlertTriangle className="h-4 w-4 shrink-0 text-amber-500" />
                            ) : step.type === "reasoning" ? (
                              <Brain className="h-4 w-4 shrink-0 text-blue-500" />
                            ) : step.type === "output" ? (
                              <MessageSquare className="h-4 w-4 shrink-0 text-emerald-500" />
                            ) : step.type === "error" ? (
                              <XCircle className="h-4 w-4 shrink-0 text-destructive" />
                            ) : (
                              <Zap className="h-4 w-4 shrink-0 text-muted-foreground" />
                            )}

                            <span className="flex-1 text-sm font-medium">{step.name}</span>

                            <span className="text-xs text-muted-foreground/60">{step.type}</span>

                            {step.requiresApproval && (
                              <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/10 px-2 py-0.5 text-[10px] font-medium text-amber-600 dark:text-amber-400">
                                <AlertTriangle className="h-2.5 w-2.5" />
                                {t.lab.approval}
                              </span>
                            )}
                          </button>

                          <AnimatePresence>
                            {isOpen && (
                              <motion.div
                                initial={{ opacity: 0, height: 0 }}
                                animate={{ opacity: 1, height: "auto" }}
                                exit={{ opacity: 0, height: 0 }}
                                className="overflow-hidden"
                              >
                                <div className="ml-11 space-y-2 rounded-lg bg-muted/30 p-4">
                                  {step.toolCall && (
                                    <p className="text-xs text-muted-foreground">
                                      {t.lab.toolLabel(step.toolCall.toolId)}
                                    </p>
                                  )}
                                  {toolInput && (
                                    <div className="rounded-md bg-background p-3">
                                      <p className="mb-1 text-[10px] font-medium uppercase tracking-wider text-muted-foreground/60">
                                        {t.lab.toolInput}
                                      </p>
                                      <pre className="text-xs whitespace-pre-wrap text-foreground">
                                        {toolInput}
                                      </pre>
                                    </div>
                                  )}
                                  {stepOutput && (
                                    <div className="rounded-md bg-background p-3">
                                      <p className="mb-1 text-[10px] font-medium uppercase tracking-wider text-muted-foreground/60">
                                        {step.type === "tool_call" ? t.lab.toolOutput : t.lab.output}
                                      </p>
                                      <pre className="text-xs whitespace-pre-wrap text-foreground">
                                        {stepOutput}
                                      </pre>
                                    </div>
                                  )}
                                </div>
                              </motion.div>
                            )}
                          </AnimatePresence>
                        </div>
                      );
                    })}
                  </div>
                </div>

                {/* Final output */}
                {execution?.output && (
                  <div
                    className={`rounded-xl border p-5 ${
                      status === "failed"
                        ? "border-destructive/30 bg-destructive/[0.03]"
                        : "border-emerald-500/20 bg-emerald-500/[0.03]"
                    }`}
                  >
                    <div className="mb-3 flex items-center gap-2">
                      {status === "failed" ? (
                        <XCircle className="h-4 w-4 text-destructive" />
                      ) : (
                        <Check className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                      )}
                      <h3
                        className={`text-sm font-semibold ${
                          status === "failed" ? "text-destructive" : "text-emerald-600 dark:text-emerald-400"
                        }`}
                      >
                        {status === "failed" ? t.lab.errorTitle : t.lab.finalOutput}
                      </h3>
                    </div>
                    <p className="text-sm leading-relaxed whitespace-pre-wrap">{execution.output}</p>
                    {execution.error && (
                      <p className="mt-2 text-xs text-destructive">
                        {execution.error.code}: {execution.error.message}
                      </p>
                    )}
                  </div>
                )}
              </motion.div>
            )}
          </AnimatePresence>

          {/* Execution history */}
          <div className="mt-10">
            <h2 className="mb-3 text-sm font-semibold">{t.lab.history}</h2>
            {history && history.length === 0 && (
              <p className="text-sm text-muted-foreground/60">{t.lab.noHistory}</p>
            )}
            <div className="space-y-2">
              {(history ?? []).slice(0, 10).map((run) => (
                <button
                  key={run._id}
                  onClick={() => {
                    setExecutionId(String(run._id));
                    setExpandedSteps(new Set());
                  }}
                  className={`flex w-full items-center gap-3 rounded-xl border p-3 text-left transition-colors hover:bg-muted/40 ${
                    String(run._id) === activeExecutionId ? "border-primary/40" : "border-border/60"
                  }`}
                >
                  <span
                    className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${statusTone(String(run.status))}`}
                  >
                    {statusLabel(String(run.status))}
                  </span>
                  <span className="flex-1 truncate text-sm">{run.input}</span>
                  <span className="text-[10px] text-muted-foreground/60">
                    {run.mode === "live" ? t.lab.modeLive : t.lab.modeDemo}
                  </span>
                  <span className="text-[10px] text-muted-foreground/60">
                    {new Date(run.startedAt).toLocaleString()}
                  </span>
                </button>
              ))}
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}
