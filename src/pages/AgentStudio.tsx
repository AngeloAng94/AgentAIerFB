import { useCallback, useMemo, useState } from "react";
import { useAction, useMutation, useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { useParams, useNavigate } from "react-router";
import { motion } from "framer-motion";
import {
  AlertTriangle,
  ArrowLeft,
  BookOpen,
  Bot,
  Check,
  CheckCircle2,
  Clock,
  FileText,
  FlaskConical,
  History,
  Info,
  Layers,
  Loader2,
  Pencil,
  Play,
  Rocket,
  Save,
  Shield,
  Trash2,
  Wrench,
  XCircle,
  Zap,
} from "lucide-react";
import { AppSidebar } from "@/components/AppSidebar";
import { AgentNotFound } from "@/components/AgentNotFound";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { DeployPanel } from "@/components/DeployPanel";
import { SchedulePanel } from "@/components/SchedulePanel";
import { useLanguage } from "@/lib/i18n";
import { useSafeAction } from "@/hooks/use-safe-action";
import { isAgentIdLike } from "@/lib/agent/agentRoute";
import { validationAllowsReady } from "@/lib/agent/agentStatus";
import { toSpecificationInput } from "@/lib/agent/resolution";
import type { Id } from "@/convex/_generated/dataModel";

const statusColors: Record<string, string> = {
  draft: "bg-muted text-muted-foreground",
  validated: "bg-blue-500/10 text-blue-600 dark:text-blue-400",
  testing: "bg-amber-500/10 text-amber-600 dark:text-amber-400",
  approved: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
  deployed: "bg-primary/10 text-primary",
};

type Tab =
  | "overview"
  | "validation"
  | "knowledge"
  | "evaluations"
  | "versions"
  | "deploy"
  | "schedules";

interface ValidationIssue {
  severity: "error" | "warning" | "info";
  code: string;
  field?: string;
  message: string;
}

interface ValidationOutcome {
  ok: boolean;
  validation: {
    valid: boolean;
    issues: ValidationIssue[];
    warnings: ValidationIssue[];
    errors: ValidationIssue[];
  };
  config: {
    model: { provider: string; name: string; temperature: number; maxTokens: number };
    tools: Array<{ toolId: string; name: string; executor: string; executable: boolean }>;
    limits: { maxIterations: number; stepTimeoutMs: number };
    mode: string;
  } | null;
  errors: string[];
}

function InfoCard({
  icon: Icon,
  title,
  children,
}: {
  icon: typeof Info;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <div className="rounded-2xl border border-border/60 bg-card p-5">
      <div className="mb-3 flex items-center gap-2">
        <Icon className="h-4 w-4 text-primary" />
        <h3 className="text-sm font-semibold">{title}</h3>
      </div>
      {children}
    </div>
  );
}

export default function AgentStudio() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { t } = useLanguage();

  const updateAgent = useMutation(api.agents.update);
  const removeAgent = useMutation(api.agents.remove);
  const updateWithVersion = useMutation(api.agents.updateWithVersion);
  const restoreVersion = useMutation(api.agents.restoreVersion);
  const uploadDocument = useMutation(api.knowledge.uploadDocument);
  const deleteDocument = useMutation(api.knowledge.deleteDocument);
  const createEvaluation = useMutation(api.evaluations.create);
  const runEvaluation = useAction(api.evaluations.run);
  const validateAndCompile = useAction(api.architect.validateAndCompile);

  // ── Route guard (FSA-05) ──
  // A malformed id is rejected BEFORE it reaches a Convex argument validator,
  // and the dependent queries only run once the agent really exists. A deleted
  // agent can therefore never make a child query throw and crash the route.
  const validAgentId = isAgentIdLike(id);
  const agentId = validAgentId ? (id as Id<"agents">) : undefined;
  const agent = useQuery(api.agents.get, agentId ? { agentId } : "skip");
  const agentReady = !!agent;
  const documents = useQuery(
    api.knowledge.listDocuments,
    agentReady && agentId ? { agentId } : "skip",
  );
  const availability = useQuery(
    api.knowledge.availability,
    agentReady && agentId ? { agentId } : "skip",
  );
  const evaluations = useQuery(
    api.evaluations.listByAgent,
    agentReady && agentId ? { agentId } : "skip",
  );
  const versions = useQuery(api.agents.listVersions, agentReady && agentId ? { agentId } : "skip");

  const [mode, setMode] = useState<"simple" | "advanced">("simple");
  const [tab, setTab] = useState<Tab>("overview");
  const [editing, setEditing] = useState(false);
  // Draft edits sit next to the stored agent, so the form always reflects what
  // the user typed without syncing state inside an effect.
  const [draft, setDraft] = useState<{ name: string; instructions: string } | null>(null);
  const name = draft?.name ?? agent?.name ?? "";
  const instructions = draft?.instructions ?? agent?.instructions ?? "";
  const [isSaving, setIsSaving] = useState(false);

  // Validation
  const [validation, setValidation] = useState<ValidationOutcome | null>(null);
  const [isValidating, setIsValidating] = useState(false);

  // Knowledge upload
  const [docName, setDocName] = useState("");
  const [docText, setDocText] = useState("");
  const [isUploading, setIsUploading] = useState(false);
  const [docError, setDocError] = useState<string | null>(null);

  // Evaluations
  const [evalName, setEvalName] = useState("");
  const [evalInput, setEvalInput] = useState("");
  const [evalExpected, setEvalExpected] = useState("");
  const [runningEvalId, setRunningEvalId] = useState<string | null>(null);

  // Versions
  const [versionNote, setVersionNote] = useState("");
  const [isVersioning, setIsVersioning] = useState(false);
  const [pageError, setPageError] = useState<string | null>(null);

  // One reusable safe action for the destructive / gated controls of this page
  // (FSA-09): busy state, double-submit guard, awaited mutation, visible
  // error and success. `window.confirm` is never used (FSA-02).
  const safe = useSafeAction();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [pendingDocDelete, setPendingDocDelete] = useState<string | null>(null);

  // The canonical specification when it was persisted, otherwise the stored
  // agent document normalized into a compilable specification (its `toolIds`
  // assignment is materialized into `tools`). Validation, Save and the runtime
  // therefore always resolve the same tool set.
  const spec = useMemo<Record<string, unknown>>(
    () =>
      agent
        ? (toSpecificationInput(
            agent as unknown as Record<string, unknown>,
          ) as unknown as Record<string, unknown>)
        : {},
    [agent],
  );

  const handleSave = useCallback(async () => {
    if (!agentId || !agent) return;
    setIsSaving(true);
    setPageError(null);
    try {
      await updateAgent({ agentId, name, instructions });
      setDraft(null);
      setEditing(false);
    } catch (err) {
      setPageError(err instanceof Error ? err.message : "Could not save the agent.");
    } finally {
      setIsSaving(false);
    }
  }, [agentId, agent, name, instructions, updateAgent]);

  /** Confirm → delete → navigate. Never a silent failure (FSA-02). */
  const handleDelete = useCallback(async () => {
    if (!agentId) return;
    const result = await safe.run(() => removeAgent({ agentId }), {
      successMessage: "Agent deleted.",
    });
    setConfirmDelete(false);
    if (result.ok) {
      // A successful delete always lands on a valid route.
      navigate("/dashboard", { replace: true });
      return;
    }
    // The failure is visible inline AND as a toast — never swallowed.
    setPageError(result.error);
  }, [agentId, removeAgent, navigate, safe]);

  const handleValidate = useCallback(async () => {
    if (!agent) return;
    setIsValidating(true);
    setPageError(null);
    try {
      const result = (await validateAndCompile({ specification: spec })) as ValidationOutcome;
      setValidation(result);
    } catch (err) {
      setPageError(err instanceof Error ? err.message : t.studio.compiledFail);
    } finally {
      setIsValidating(false);
    }
  }, [agent, spec, validateAndCompile, t]);

  /**
   * "Validate" really validates (FSA-08): it runs the SAME pipeline the runtime
   * runs (Validation → Dependency Resolution → Compiler) and only marks the
   * agent `validated` when that pipeline SUCCEEDS. A failure is reported and
   * leaves the status untouched.
   */
  const handleValidateAndMark = useCallback(async () => {
    if (!agent || !agentId) return;
    setPageError(null);
    setIsValidating(true);
    const result = await safe.run(
      async () => {
        const outcome = (await validateAndCompile({ specification: spec })) as ValidationOutcome;
        setValidation(outcome);
        if (!validationAllowsReady(outcome)) {
          throw new Error(t.studio.validationInvalid);
        }
        await updateAgent({ agentId, status: "validated" });
        return outcome;
      },
      { successMessage: t.studio.validationValid },
    );
    setIsValidating(false);
    if (!result.ok) setPageError(result.error);
  }, [agent, agentId, safe, spec, validateAndCompile, updateAgent, t]);

  const handleUpload = useCallback(async () => {
    if (!agentId || !docName.trim() || !docText.trim()) return;
    setIsUploading(true);
    setDocError(null);
    try {
      const result = await uploadDocument({
        agentId,
        name: docName.trim(),
        mimeType: "text/plain",
        size: docText.length,
        text: docText,
      });
      if (result.status === "failed") {
        setDocError(result.error || "The document could not be processed.");
      } else {
        setDocName("");
        setDocText("");
      }
    } catch (err) {
      setDocError(err instanceof Error ? err.message : "Upload failed.");
    } finally {
      setIsUploading(false);
    }
  }, [agentId, docName, docText, uploadDocument]);

  /** Delete a knowledge document (confirm → safe action, FSA-09). */
  const handleDeleteDocument = useCallback(async () => {
    if (!pendingDocDelete) return;
    const documentId = pendingDocDelete as Id<"knowledgeDocuments">;
    const result = await safe.run(() => deleteDocument({ documentId }), {
      successMessage: "Knowledge document deleted.",
    });
    setPendingDocDelete(null);
    if (!result.ok) setDocError(result.error);
  }, [pendingDocDelete, deleteDocument, safe]);

  const handleCreateEvaluation = useCallback(async () => {
    if (!agentId || !evalName.trim() || !evalInput.trim()) return;
    setPageError(null);
    try {
      await createEvaluation({
        agentId,
        name: evalName.trim(),
        input: evalInput.trim(),
        expectedBehavior: evalExpected.trim(),
      });
      setEvalName("");
      setEvalInput("");
      setEvalExpected("");
    } catch (err) {
      setPageError(err instanceof Error ? err.message : "Could not create the test case.");
    }
  }, [agentId, evalName, evalInput, evalExpected, createEvaluation]);

  const handleRunEvaluation = useCallback(
    async (evaluationId: string) => {
      setRunningEvalId(evaluationId);
      setPageError(null);
      try {
        await runEvaluation({ evaluationId: evaluationId as Id<"evaluations"> });
      } catch (err) {
        setPageError(err instanceof Error ? err.message : "Evaluation failed.");
      } finally {
        setRunningEvalId(null);
      }
    },
    [runEvaluation],
  );

  const handleCreateVersion = useCallback(async () => {
    if (!agentId || !agent) return;
    setIsVersioning(true);
    setPageError(null);
    try {
      await updateWithVersion({
        agentId,
        specification: spec,
        note: versionNote.trim() || undefined,
      });
      setVersionNote("");
    } catch (err) {
      setPageError(err instanceof Error ? err.message : "Could not create a version.");
    } finally {
      setIsVersioning(false);
    }
  }, [agentId, agent, spec, versionNote, updateWithVersion]);

  const handleRestore = useCallback(
    async (version: number) => {
      if (!agentId) return;
      setPageError(null);
      try {
        await restoreVersion({ agentId, version });
      } catch (err) {
        setPageError(err instanceof Error ? err.message : "Could not restore the version.");
      }
    },
    [agentId, restoreVersion],
  );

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
    // Deleted in another tab, removed while this page was open, or a stale deep
    // link: a controlled state, never the root error boundary.
    return <AgentNotFound kind="NOT_FOUND" />;
  }

  const tabs: Array<{ key: Tab; label: string; icon: typeof Info }> = [
    { key: "overview", label: t.studio.tabOverview, icon: Info },
    { key: "validation", label: t.studio.tabValidation, icon: CheckCircle2 },
    { key: "knowledge", label: `${t.studio.tabKnowledge} (${availability?.retrievable ?? 0})`, icon: BookOpen },
    { key: "evaluations", label: `${t.studio.tabEvaluations} (${evaluations?.length ?? 0})`, icon: FlaskConical },
    { key: "versions", label: `${t.studio.tabVersions} (${versions?.length ?? 0})`, icon: History },
    { key: "deploy", label: "Deploy & Integrate", icon: Rocket },
    { key: "schedules", label: "Schedules", icon: Clock },
  ];

  const inputClass =
    "w-full rounded-xl border border-border bg-background px-3.5 py-2.5 text-sm placeholder:text-muted-foreground/50 focus:border-primary/50 focus:outline-none focus:ring-2 focus:ring-primary/20";

  const severityStyles: Record<string, string> = {
    error: "text-destructive",
    warning: "text-amber-600 dark:text-amber-400",
    info: "text-blue-600 dark:text-blue-400",
  };

  return (
    <div className="min-h-screen bg-background">
      <AppSidebar />
      <main className="ml-64 min-h-screen">
        <div className="mx-auto max-w-4xl px-8 py-10">
          <motion.button
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            onClick={() => navigate("/dashboard")}
            className="mb-6 flex items-center gap-2 text-sm text-muted-foreground transition-colors hover:text-foreground"
          >
            <ArrowLeft className="h-4 w-4" />
            {t.studio.back}
          </motion.button>

          {/* Header */}
          <motion.div
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            className="flex flex-wrap items-start justify-between gap-4"
          >
            <div className="flex items-start gap-4">
              <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-primary/10 text-primary">
                <Bot className="h-6 w-6" />
              </div>
              <div>
                {editing ? (
                  <input
                    value={name}
                    onChange={(e) => setDraft({ name: e.target.value, instructions })}
                    className="rounded-lg border border-border bg-background px-3 py-1.5 text-xl font-bold focus:border-primary/50 focus:outline-none focus:ring-2 focus:ring-primary/20"
                  />
                ) : (
                  <h1 className="text-2xl font-bold tracking-tight">{agent.name}</h1>
                )}
                <p className="mt-1 max-w-xl text-sm text-muted-foreground">
                  {agent.description || agent.goal}
                </p>
                <div className="mt-2 flex items-center gap-3">
                  <span
                    className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium ${
                      statusColors[agent.status] || "bg-muted text-muted-foreground"
                    }`}
                  >
                    {agent.status}
                  </span>
                  <span className="text-xs text-muted-foreground/60">v{agent.version}</span>
                  <span className="text-xs text-muted-foreground/60">
                    <Clock className="mr-1 inline h-3 w-3" />
                    {new Date(agent.updatedAt).toLocaleDateString()}
                  </span>
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {agent.status === "draft" && (
                <button
                  onClick={handleValidateAndMark}
                  disabled={safe.busy || isValidating}
                  aria-label={t.studio.validate}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500/10 px-3 py-2 text-xs font-medium text-emerald-600 dark:text-emerald-400 transition-all hover:bg-emerald-500/20 disabled:opacity-50"
                >
                  {safe.busy || isValidating ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Check className="h-3.5 w-3.5" />
                  )}
                  {t.studio.validate}
                </button>
              )}
              <button
                onClick={() => {
                  if (editing) {
                    handleSave();
                  } else {
                    setDraft({ name: agent.name, instructions: agent.instructions || "" });
                    setEditing(true);
                  }
                }}
                disabled={isSaving}
                className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-card px-3 py-2 text-xs font-medium transition-all hover:bg-accent"
              >
                {isSaving ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : editing ? (
                  <Save className="h-3.5 w-3.5" />
                ) : (
                  <Pencil className="h-3.5 w-3.5" />
                )}
                {editing ? t.studio.save : t.studio.edit}
              </button>
              <button
                onClick={() => navigate(`/agent/${id}/test`)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-2 text-xs font-medium text-primary-foreground transition-all hover:bg-primary/90"
              >
                <FlaskConical className="h-3.5 w-3.5" />
                {t.studio.openLab}
              </button>
              <button
                onClick={() => setTab("deploy")}
                className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-card px-3 py-2 text-xs font-medium transition-all hover:bg-accent"
              >
                <Rocket className="h-3.5 w-3.5" />
                Deploy
              </button>
              <button
                onClick={() => setConfirmDelete(true)}
                disabled={safe.busy}
                aria-label="Delete agent"
                title="Delete agent"
                className="inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-medium text-destructive transition-all hover:bg-destructive/10 disabled:opacity-50"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          </motion.div>

          {/* Simple / Advanced */}
          <div className="mt-6 flex flex-wrap items-center gap-3 rounded-2xl border border-border/60 bg-muted/20 p-3">
            <div className="flex rounded-xl border border-border bg-background p-0.5">
              {(["simple", "advanced"] as const).map((option) => (
                <button
                  key={option}
                  onClick={() => setMode(option)}
                  className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                    mode === option ? "bg-primary/10 text-primary" : "text-muted-foreground"
                  }`}
                >
                  {option === "simple" ? t.studio.modeSimple : t.studio.modeAdvanced}
                </button>
              ))}
            </div>
            <p className="flex-1 text-xs text-muted-foreground">
              {mode === "simple" ? t.studio.modeSimpleHint : t.studio.modeAdvancedHint}
            </p>
          </div>

          {pageError && (
            <div className="mt-4 rounded-xl bg-destructive/10 p-3">
              <p className="text-xs font-semibold text-destructive">{pageError}</p>
            </div>
          )}

          {/* Tabs */}
          <div className="mt-6 flex flex-wrap gap-1 border-b border-border">
            {tabs.map((item) => (
              <button
                key={item.key}
                onClick={() => setTab(item.key)}
                className={`inline-flex items-center gap-1.5 rounded-t-lg px-3.5 py-2.5 text-xs font-medium transition-colors ${
                  tab === item.key
                    ? "border-b-2 border-primary text-primary"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <item.icon className="h-3.5 w-3.5" />
                {item.label}
              </button>
            ))}
          </div>

          {/* ── Overview ── */}
          {tab === "overview" && (
            <div className="mt-6 grid gap-4 lg:grid-cols-2">
              <InfoCard icon={Info} title={t.studio.goal}>
                <p className="text-sm leading-relaxed">{agent.goal}</p>
              </InfoCard>

              <InfoCard icon={Zap} title={t.studio.modelLabel}>
                <p className="text-sm font-medium">{agent.model?.name || "gpt-4o"}</p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {agent.model?.provider || "openai"}
                  {agent.model?.temperature !== undefined ? ` · temp ${agent.model.temperature}` : ""}
                </p>
              </InfoCard>

              <div className="lg:col-span-2">
                <InfoCard icon={Info} title={t.studio.instructions}>
                  {editing ? (
                    <textarea
                      value={instructions}
                      onChange={(e) => setDraft({ name, instructions: e.target.value })}
                      rows={6}
                      className="w-full resize-none rounded-lg border border-border bg-background px-3 py-2 text-sm leading-relaxed focus:border-primary/50 focus:outline-none focus:ring-2 focus:ring-primary/20"
                    />
                  ) : (
                    <p className="text-sm leading-relaxed whitespace-pre-wrap">
                      {agent.instructions || t.studio.noInstructions}
                    </p>
                  )}
                </InfoCard>
              </div>

              <InfoCard icon={Wrench} title={t.studio.tools(agent.toolIds.length)}>
                <div className="space-y-2">
                  {agent.toolIds.map((toolId: string) => (
                    <div
                      key={toolId}
                      className="flex items-center gap-2 rounded-lg bg-muted/50 px-3 py-2"
                    >
                      <Wrench className="h-3.5 w-3.5 text-primary" />
                      <span className="text-sm">{toolId.replace(/_/g, " ")}</span>
                    </div>
                  ))}
                  {agent.toolIds.length === 0 && (
                    <p className="text-sm text-muted-foreground/60">{t.studio.noTools}</p>
                  )}
                </div>
              </InfoCard>

              <InfoCard icon={BookOpen} title={t.studio.knowledge(agent.knowledge.length)}>
                <div className="space-y-2">
                  {agent.knowledge.map(
                    (k: { id: string; name: string; type: string; description?: string }) => (
                      <div
                        key={k.id}
                        className="flex items-center gap-2 rounded-lg bg-muted/50 px-3 py-2"
                      >
                        <BookOpen className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
                        <div>
                          <p className="text-sm font-medium">{k.name}</p>
                          <p className="text-xs text-muted-foreground">{k.type}</p>
                        </div>
                      </div>
                    ),
                  )}
                  {agent.knowledge.length === 0 && (
                    <p className="text-sm text-muted-foreground/60">{t.studio.noKnowledge}</p>
                  )}
                  <p className="pt-1 text-[11px] text-muted-foreground/70">
                    {t.studio.knowledgeRetrievable}: {availability?.retrievable ?? 0} ·{" "}
                    {t.studio.knowledgeChunks(availability?.chunks ?? 0)}
                  </p>
                </div>
              </InfoCard>

              <div className="lg:col-span-2">
                <InfoCard icon={Wrench} title={t.studio.workflow(agent.workflow.length)}>
                  <div className="space-y-0">
                    {agent.workflow.map(
                      (
                        ws: { id: string; name: string; description?: string; toolId?: string },
                        i: number,
                      ) => (
                        <div key={ws.id} className="relative flex items-start gap-3 pb-3">
                          <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-primary/10 text-[10px] font-bold text-primary">
                            {i + 1}
                          </div>
                          <div>
                            <p className="text-sm font-medium">{ws.name}</p>
                            <p className="text-xs text-muted-foreground">{ws.description}</p>
                            {ws.toolId && (
                              <span className="mt-1 inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[10px] text-muted-foreground">
                                <Wrench className="h-2.5 w-2.5" />
                                {ws.toolId}
                              </span>
                            )}
                          </div>
                        </div>
                      ),
                    )}
                  </div>
                </InfoCard>
              </div>

              {mode === "advanced" && (
                <>
                  <div className="lg:col-span-2">
                    <InfoCard icon={Shield} title={t.studio.permissions}>
                      <div className="space-y-4">
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-medium text-muted-foreground">
                            {t.studio.access}
                          </span>
                          <span className="inline-flex rounded-full bg-primary/10 px-2.5 py-1 text-[11px] font-medium text-primary">
                            {agent.permissions.mode}
                          </span>
                        </div>

                        {agent.permissions.requiresApproval.length > 0 && (
                          <div className="rounded-lg bg-amber-500/10 p-3">
                            <p className="flex items-center gap-2 text-xs font-medium text-amber-600 dark:text-amber-400">
                              <AlertTriangle className="h-3.5 w-3.5" />
                              {t.studio.approvalFor}
                            </p>
                            <ul className="mt-1 space-y-0.5">
                              {agent.permissions.requiresApproval.map((item: string, i: number) => (
                                <li key={i} className="text-xs text-muted-foreground">
                                  • {item}
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}

                        {agent.guardrails.length > 0 && (
                          <div>
                            <p className="mb-2 text-xs font-medium text-muted-foreground">
                              {t.studio.guardrailsLabel}
                            </p>
                            <ul className="space-y-1">
                              {agent.guardrails.map((g: string, i: number) => (
                                <li
                                  key={i}
                                  className="flex items-start gap-2 text-xs text-muted-foreground"
                                >
                                  <Shield className="mt-0.5 h-3 w-3 shrink-0 text-primary/60" />
                                  {g}
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}
                      </div>
                    </InfoCard>
                  </div>

                  <InfoCard icon={Clock} title={t.studio.triggersLabel}>
                    <div className="space-y-2">
                      {agent.triggers.map((trigger: { type: string; config?: string }) => (
                        <div
                          key={trigger.type}
                          className="flex items-center justify-between rounded-lg bg-muted/50 px-3 py-2"
                        >
                          <span className="text-sm">
                            {trigger.type === "schedule"
                              ? t.studio.triggerScheduled
                              : trigger.type === "webhook"
                                ? t.studio.triggerWebhook
                                : t.studio.triggerManual}
                          </span>
                          <span className="text-[10px] text-muted-foreground/70">
                            {trigger.config || t.studio.notAvailableHere}
                          </span>
                        </div>
                      ))}
                    </div>
                  </InfoCard>

                  <InfoCard icon={Layers} title={t.studio.specJson}>
                    <pre className="max-h-80 overflow-auto rounded-lg bg-muted/40 p-3 text-[10px] leading-4">
                      {JSON.stringify(spec, null, 2)}
                    </pre>
                  </InfoCard>
                </>
              )}
            </div>
          )}

          {/* ── Validation ── */}
          {tab === "validation" && (
            <div className="mt-6 space-y-4">
              <div className="flex items-center justify-between rounded-2xl border border-border/60 bg-card p-5">
                <div>
                  <h3 className="text-sm font-semibold">{t.studio.tabValidation}</h3>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {mode === "advanced" ? t.studio.modeAdvancedHint : t.studio.modeSimpleHint}
                  </p>
                </div>
                <button
                  onClick={handleValidate}
                  disabled={isValidating}
                  className="inline-flex items-center gap-2 rounded-xl bg-primary px-4 py-2.5 text-xs font-semibold text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
                >
                  {isValidating ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      {t.studio.validating}
                    </>
                  ) : (
                    t.studio.runValidation
                  )}
                </button>
              </div>

              {validation && (
                <>
                  <div
                    className={`rounded-2xl border p-5 ${
                      validation.validation.valid
                        ? "border-emerald-500/30 bg-emerald-500/[0.04]"
                        : "border-destructive/30 bg-destructive/[0.04]"
                    }`}
                  >
                    <div className="flex items-center gap-2">
                      {validation.validation.valid ? (
                        <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                      ) : (
                        <XCircle className="h-4 w-4 text-destructive" />
                      )}
                      <p
                        className={`text-sm font-semibold ${
                          validation.validation.valid ? "text-emerald-700 dark:text-emerald-400" : "text-destructive"
                        }`}
                      >
                        {validation.validation.valid
                          ? t.studio.validationValid
                          : t.studio.validationInvalid}
                      </p>
                    </div>
                    <p className="mt-2 text-xs text-muted-foreground">
                      {validation.ok ? t.studio.compiledOk : t.studio.compiledFail}
                    </p>
                  </div>

                  {validation.validation.issues.length > 0 && (
                    <div className="rounded-2xl border border-border/60 bg-card p-5">
                      <ul className="space-y-2">
                        {validation.validation.issues.map((issue, i) => (
                          <li key={`${issue.code}-${i}`} className="flex items-start gap-2">
                            <span className={`mt-0.5 text-xs ${severityStyles[issue.severity]}`}>
                              {issue.severity === "error" ? "✕" : issue.severity === "warning" ? "⚠" : "ℹ"}
                            </span>
                            <div>
                              <p className="text-sm">{issue.message}</p>
                              <p className="text-[10px] text-muted-foreground/70">
                                {issue.code}
                                {issue.field ? ` · ${issue.field}` : ""}
                              </p>
                            </div>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {validation.config && (
                    <InfoCard icon={Layers} title={t.studio.runtimeConfig}>
                      <div className="space-y-2 text-xs text-muted-foreground">
                        <p>
                          {validation.config.model.provider} · {validation.config.model.name} ·{" "}
                          {validation.config.mode}
                        </p>
                        <ul className="space-y-1">
                          {validation.config.tools.map((tool) => (
                            <li key={tool.toolId} className="flex items-center gap-2">
                              <Wrench className="h-3 w-3 text-primary/70" />
                              {tool.name}
                              <span className="text-[10px] text-muted-foreground/60">
                                {tool.executor}
                                {tool.executable ? "" : " (demo)"}
                              </span>
                            </li>
                          ))}
                        </ul>
                        <p className="text-[10px] text-muted-foreground/60">
                          max {validation.config.limits.maxIterations} iterations ·{" "}
                          {validation.config.limits.stepTimeoutMs / 1000}s step timeout
                        </p>
                      </div>
                    </InfoCard>
                  )}
                </>
              )}
            </div>
          )}

          {/* ── Knowledge ── */}
          {tab === "knowledge" && (
            <div className="mt-6 space-y-4">
              <div className="grid gap-3 sm:grid-cols-3">
                <div className="rounded-2xl border border-border/60 bg-card p-4">
                  <p className="text-lg font-bold">{agent.knowledge.length}</p>
                  <p className="text-[10px] text-muted-foreground/60">
                    {t.studio.knowledgeConfigured}
                  </p>
                </div>
                <div className="rounded-2xl border border-border/60 bg-card p-4">
                  <p className="text-lg font-bold">{availability?.retrievable ?? 0}</p>
                  <p className="text-[10px] text-muted-foreground/60">
                    {t.studio.knowledgeRetrievable}
                  </p>
                </div>
                <div className="rounded-2xl border border-border/60 bg-card p-4">
                  <p className="text-lg font-bold">{availability?.chunks ?? 0}</p>
                  <p className="text-[10px] text-muted-foreground/60">
                    {t.studio.knowledgeChunks(availability?.chunks ?? 0)}
                  </p>
                </div>
              </div>

              <p className="rounded-xl border border-border/60 bg-muted/30 p-3 text-[11px] leading-relaxed text-muted-foreground">
                {t.studio.knowledgeLocalRetrieval}
              </p>

              <div className="rounded-2xl border border-border/60 bg-card p-5">
                <h3 className="mb-3 text-sm font-semibold">{t.studio.addDocument}</h3>
                <input
                  value={docName}
                  onChange={(e) => setDocName(e.target.value)}
                  placeholder={t.studio.docName}
                  className={inputClass}
                />
                <textarea
                  value={docText}
                  onChange={(e) => setDocText(e.target.value)}
                  placeholder={t.studio.docText}
                  rows={5}
                  className={`${inputClass} mt-3 resize-none`}
                />
                <div className="mt-3 flex flex-wrap items-center gap-3">
                  <input
                    type="file"
                    accept=".txt,.md,.markdown,text/plain,text/markdown"
                    onChange={async (e) => {
                      const file = e.target.files?.[0];
                      if (!file) return;
                      const text = await file.text();
                      setDocName(file.name);
                      setDocText(text);
                    }}
                    className="text-xs text-muted-foreground"
                  />
                  <button
                    onClick={handleUpload}
                    disabled={isUploading || !docName.trim() || !docText.trim()}
                    className="inline-flex items-center gap-2 rounded-xl bg-primary px-4 py-2 text-xs font-semibold text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
                  >
                    {isUploading ? (
                      <>
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        {t.studio.processing}
                      </>
                    ) : (
                      t.studio.addToKnowledge
                    )}
                  </button>
                </div>
                {docError && <p className="mt-2 text-xs text-destructive">{docError}</p>}
              </div>

              <div className="rounded-2xl border border-border/60 bg-card p-5">
                <h3 className="mb-3 text-sm font-semibold">{t.studio.tabKnowledge}</h3>
                {documents && documents.length === 0 && (
                  <p className="text-sm text-muted-foreground/60">{t.studio.noDocuments}</p>
                )}
                <div className="space-y-2">
                  {(documents ?? []).map((doc) => (
                    <div
                      key={doc._id}
                      className="flex items-center gap-3 rounded-xl bg-muted/40 px-3 py-2"
                    >
                      <FileText className="h-4 w-4 text-primary/70" />
                      <div className="flex-1">
                        <p className="text-sm font-medium">{doc.name}</p>
                        <p className="text-[10px] text-muted-foreground/70">
                          {doc.status === "ready"
                            ? `${t.studio.knowledgeRetrievable} · ${t.studio.knowledgeChunks(doc.chunkCount)}`
                            : doc.error || doc.status}
                        </p>
                      </div>
                      <span
                        className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                          doc.status === "ready"
                            ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                            : doc.status === "processing"
                              ? "bg-amber-500/10 text-amber-600 dark:text-amber-400"
                              : "bg-destructive/10 text-destructive"
                        }`}
                      >
                        {doc.status}
                      </span>
                      <button
                        onClick={() => setPendingDocDelete(String(doc._id))}
                        aria-label={`${t.studio.remove}: ${doc.name}`}
                        title={t.studio.remove}
                        className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* ── Evaluations ── */}
          {tab === "evaluations" && (
            <div className="mt-6 space-y-4">
              <p className="text-xs text-muted-foreground">{t.studio.evalHint}</p>
              <p className="rounded-xl border border-border/60 bg-muted/30 p-3 text-[11px] leading-relaxed text-muted-foreground">
                {t.studio.evalDeterministic}
              </p>

              <div className="rounded-2xl border border-border/60 bg-card p-5">
                <input
                  value={evalName}
                  onChange={(e) => setEvalName(e.target.value)}
                  placeholder={t.studio.evalName}
                  className={inputClass}
                />
                <textarea
                  value={evalInput}
                  onChange={(e) => setEvalInput(e.target.value)}
                  placeholder={t.studio.evalInput}
                  rows={3}
                  className={`${inputClass} mt-3 resize-none`}
                />
                <input
                  value={evalExpected}
                  onChange={(e) => setEvalExpected(e.target.value)}
                  placeholder={t.studio.evalExpected}
                  className={`${inputClass} mt-3`}
                />
                <button
                  onClick={handleCreateEvaluation}
                  disabled={!evalName.trim() || !evalInput.trim()}
                  className="mt-3 inline-flex items-center gap-2 rounded-xl bg-primary px-4 py-2 text-xs font-semibold text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
                >
                  {t.studio.addEval}
                </button>
              </div>

              {evaluations && evaluations.length === 0 && (
                <p className="text-sm text-muted-foreground/60">{t.studio.noEvals}</p>
              )}

              <div className="space-y-2">
                {(evaluations ?? []).map((item) => (
                  <div key={item._id} className="rounded-2xl border border-border/60 bg-card p-4">
                    <div className="flex items-center gap-3">
                      <div className="flex-1">
                        <p className="text-sm font-medium">{item.name}</p>
                        <p className="mt-0.5 text-xs text-muted-foreground">{item.input}</p>
                      </div>
                      <span
                        className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                          item.status === "pass"
                            ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                            : item.status === "fail"
                              ? "bg-destructive/10 text-destructive"
                              : "bg-muted text-muted-foreground"
                        }`}
                      >
                        {item.status === "pass"
                          ? t.studio.evalPass
                          : item.status === "fail"
                            ? t.studio.evalFail
                            : t.studio.evalPending}
                      </span>
                      <button
                        onClick={() => handleRunEvaluation(item._id)}
                        disabled={runningEvalId === item._id}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
                      >
                        {runningEvalId === item._id ? (
                          <>
                            <Loader2 className="h-3 w-3 animate-spin" />
                            {t.studio.evalRunning}
                          </>
                        ) : (
                          <>
                            <Play className="h-3 w-3" />
                            {t.studio.runEval}
                          </>
                        )}
                      </button>
                    </div>
                    {item.lastResult && (
                      <div className="mt-3 rounded-lg bg-muted/40 p-3">
                        <p className="text-[10px] uppercase tracking-wider text-muted-foreground/60">
                          {t.lab.output}
                        </p>
                        <p className="mt-1 text-xs whitespace-pre-wrap">{item.lastResult.actual}</p>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* ── Deploy & Integrate ── */}
          {tab === "deploy" && agentId && <DeployPanel agentId={agentId} />}

          {/* ── Schedules: real, cron-triggered runs of this agent ── */}
          {tab === "schedules" && agentId && <SchedulePanel agentId={agentId} />}

          {/* ── Versions ── */}
          {tab === "versions" && (
            <div className="mt-6 space-y-4">
              <div className="rounded-2xl border border-border/60 bg-card p-5">
                <p className="text-sm font-medium">{t.studio.currentVersion(agent.version)}</p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {t.studio.tabVersions} · {versions?.length ?? 0}
                </p>
                <div className="mt-3 flex flex-wrap items-center gap-3">
                  <input
                    value={versionNote}
                    onChange={(e) => setVersionNote(e.target.value)}
                    placeholder={t.studio.versionNotePlaceholder}
                    className={`${inputClass} max-w-sm`}
                  />
                  <button
                    onClick={handleCreateVersion}
                    disabled={isVersioning}
                    className="inline-flex items-center gap-2 rounded-xl bg-primary px-4 py-2 text-xs font-semibold text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
                  >
                    {isVersioning ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Save className="h-3.5 w-3.5" />
                    )}
                    {t.studio.createVersion}
                  </button>
                </div>
              </div>

              <div className="space-y-2">
                {(versions ?? []).map((version) => (
                  <div
                    key={version._id}
                    className="flex items-center gap-3 rounded-2xl border border-border/60 bg-card p-4"
                  >
                    <span className="rounded-full bg-primary/10 px-2.5 py-1 text-[10px] font-semibold text-primary">
                      v{version.version}
                    </span>
                    <div className="flex-1">
                      <p className="text-sm">{version.note || "—"}</p>
                      <p className="text-[10px] text-muted-foreground/70">
                        {new Date(version.createdAt).toLocaleString()}
                      </p>
                    </div>
                    {version.version !== agent.version && (
                      <button
                        onClick={() => handleRestore(version.version)}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
                      >
                        {t.studio.restore}
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </main>

      {/* In-app confirmation for destructive actions (replaces window.confirm) */}
      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title="Delete this agent?"
        description={t.studio.deleteConfirm}
        confirmLabel="Delete agent"
        destructive
        busy={safe.busy}
        onConfirm={handleDelete}
      />
      <ConfirmDialog
        open={pendingDocDelete !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDocDelete(null);
        }}
        title="Delete this knowledge document?"
        description="Its indexed chunks are removed with it. A deployment keeps the corpus it pinned until it is redeployed."
        confirmLabel="Delete document"
        destructive
        busy={safe.busy}
        onConfirm={handleDeleteDocument}
      />
    </div>
  );
}
