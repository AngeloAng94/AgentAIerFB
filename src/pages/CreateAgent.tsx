import { useState, useCallback } from "react";
import { useAuth } from "@/hooks/use-auth";
import { AppSidebar } from "@/components/AppSidebar";
import { useLanguage } from "@/lib/i18n";
import { useMutation, useAction } from "convex/react";
import { api } from "@/convex/_generated/api";
import { useNavigate, useSearchParams } from "react-router";
import { readPromptParam } from "@/lib/landing/exampleFlow";
import { motion, AnimatePresence } from "framer-motion";
import {
  ArrowLeft,
  ArrowRight,
  Bot,
  Check,
  ChevronDown,
  ChevronUp,
  Info,
  Loader2,
  MessageSquare,
  Sparkles,
  Wrench,
  Shield,
  BookOpen,
  Workflow,
  AlertTriangle,
} from "lucide-react";
import type {
  ArchitectFeasibility,
  IntentAnalysis,
  ClarifyingQuestion,
} from "@/types/agent";

/** Label for each Architect verdict (see src/lib/agent/feasibility.ts). */
const FEASIBILITY_LABEL: Record<string, string> = {
  REQUIRES_CONFIGURATION: "Requires configuration",
  REQUIRES_CAPABILITY: "Capability not available",
  NOT_AN_AGENT_TASK: "Not an agent task",
};

// Example prompts are defined as a function to support i18n
function getExamplePrompts(t: ReturnType<typeof import("@/lib/i18n").useLanguage>["t"]) {
  return [
    { label: t.create.ex1label, prompt: t.create.ex1prompt },
    { label: t.create.ex2label, prompt: t.create.ex2prompt },
    { label: t.create.ex3label, prompt: t.create.ex3prompt },
    { label: t.create.ex4label, prompt: t.create.ex4prompt },
    { label: t.create.ex5label, prompt: t.create.ex5prompt },
    { label: t.create.ex6label, prompt: t.create.ex6prompt },
    { label: t.create.ex7label, prompt: t.create.ex7prompt },
    { label: t.create.ex8label, prompt: t.create.ex8prompt },
  ];
}

type Step = "input" | "analyzing" | "clarifying" | "generating" | "review";

export default function CreateAgent() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const createAgent = useMutation(api.agents.create);
  const analyzeIntent = useAction(api.architect.analyzeIntent);
  const generateSpecification = useAction(api.architect.generateSpecification);

  const [step, setStep] = useState<Step>("input");
  // A landing example (or any deep link) can carry the prompt in ?prompt=…, so
  // the description arrives pre-filled instead of being silently dropped.
  const [searchParams] = useSearchParams();
  const [prompt, setPrompt] = useState(() => readPromptParam(searchParams.toString()));
  const [analysis, setAnalysis] = useState<IntentAnalysis | null>(null);
  const [questions, setQuestions] = useState<ClarifyingQuestion[]>([]);
  const [answers, setAnswers] = useState<Record<number, string>>({});
  const [specification, setSpecification] = useState<Record<string, unknown> | null>(null);
  const [isExpanded, setIsExpanded] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The Architect's structured verdict when the request cannot be built here.
  const [feasibility, setFeasibility] = useState<ArchitectFeasibility | null>(null);
  const { t } = useLanguage();
  const [conversationHistory, setConversationHistory] = useState<
    Array<{ role: "user" | "assistant"; content: string }>
  >([]);



  const generateSpecFrom = useCallback(async (
    goal: string,
    domain: string,
    request: string,
    userAnswers?: Array<{ question: string; answer: string }>,
  ) => {
    setStep("generating");
    setError(null);

    try {
      // `request` is the user's ORIGINAL wording: the Architect keeps it and
      // never re-scopes it into a different capability.
      const data = await generateSpecification({ goal, domain, request, userAnswers });

      // A structured refusal is NOT an error and NOT a generated agent: the page
      // shows what is missing instead of pretending an agent was built.
      if (data.feasibility && data.feasibility.executable === false) {
        setFeasibility(data.feasibility as ArchitectFeasibility);
        setSpecification(null);
        setStep("input");
        return;
      }

      // The Architect returns the canonical specification; this page treats it as
      // a JSON document and persists it through agents.create.
      const spec = (data.specification ?? data) as unknown as Record<string, unknown>;
      if (!spec || !spec.name) {
        throw new Error(t.create.errorGenerate);
      }
      setFeasibility(null);
      setSpecification(spec);
      setStep("review");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Generation failed");
      setStep("input");
    }
  }, [generateSpecification, t.create.errorGenerate]);

  const handleAnalyze = useCallback(async () => {
    if (!prompt.trim()) return;
    setStep("analyzing");
    setError(null);

    try {
      const data = await analyzeIntent({ prompt, conversationHistory });

      // Feasibility gate: the Architect states whether THIS deployment can
      // execute the request. A refusal is a structured result, not a generated
      // agent — and the requested capability is never swapped for another one.
      if (data.feasibility && data.feasibility.executable === false) {
        setFeasibility(data.feasibility as ArchitectFeasibility);
        setError(null);
        setAnalysis(null);
        setSpecification(null);
        setStep("input");
        return;
      }

      const intentAnalysis = (data.analysis ?? data) as unknown as IntentAnalysis;

      if (!intentAnalysis || !intentAnalysis.goal) {
        throw new Error(t.create.errorParse);
      }
      setFeasibility(null);

      setAnalysis(intentAnalysis);
      setConversationHistory((prev) => [
        ...prev,
        { role: "user", content: prompt },
        { role: "assistant", content: `I've analyzed your request. ${intentAnalysis.goal}` },
      ]);

      if (intentAnalysis.missingInformation && intentAnalysis.missingInformation.length > 0) {
        const qs: ClarifyingQuestion[] = intentAnalysis.missingInformation.map((q) => ({
          question: q,
          context: "This information will help me design a more effective agent.",
        }));
        setQuestions(qs);
        setStep("clarifying");
      } else {
        await generateSpecFrom(intentAnalysis.goal, intentAnalysis.domain, prompt);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Analysis failed");
      setStep("input");
    }
  }, [
    prompt,
    conversationHistory,
    analyzeIntent,
    generateSpecFrom,
    t.create.errorParse,
    t.create.errorAnalysis,
  ]);

  const handleGenerateSpec = useCallback(async (userAnswers?: Array<{ question: string; answer: string }>) => {
    if (!analysis) return;
    await generateSpecFrom(analysis.goal, analysis.domain, prompt, userAnswers);
  }, [analysis, prompt, generateSpecFrom]);

  const handleSubmitAnswers = useCallback(async () => {
    const userAnswers = questions.map((q, i) => ({
      question: q.question,
      answer: answers[i] || "No answer provided",
    }));
    await handleGenerateSpec(userAnswers);
  }, [questions, answers, handleGenerateSpec]);

  const handleSaveAgent = useCallback(async () => {
    if (!specification) return;
    if (!user?._id) {
      setError(t.create.errorSave);
      return;
    }

    setIsSaving(true);
    setError(null);

    try {
      const spec = specification as Record<string, unknown>;
      const tools = (spec.tools as Array<Record<string, unknown>>) || [];
      const model = (spec.model as Record<string, unknown>) || {};
      const perm = (spec.permissions as Record<string, unknown>) || {};

      // Convex optional fields accept undefined but NOT null — convert any
      // nulls coming from the generated spec before sending the payload.
      const strOrNull = (value: unknown): string | undefined =>
        typeof value === "string" && value.trim() !== "" ? value : undefined;

      const allowedModes = ["read-only", "read-create", "read-modify", "full-access"];
      const permMode =
        typeof perm.mode === "string" && allowedModes.includes(perm.mode)
          ? perm.mode
          : "read-only";

      // No userId is sent: Convex derives the owner from the session.
      const agentId = await createAgent({
        name: (spec.name as string) || "Untitled Agent",
        description: (spec.description as string) || "",
        goal: (spec.goal as string) || "",
        instructions: (spec.instructions as string) || "",
        domain: (spec.domain as string) || "",
        // The canonical AgentSpecification is persisted as-is (tools included).
        // Without it the runtime could only see the flattened fields and would
        // report every workflow tool reference as "not enabled".
        specification: spec,
        model: {
          provider: strOrNull(model.provider) || "openai",
          name: strOrNull(model.name) || "gpt-4o",
          temperature: typeof model.temperature === "number" ? model.temperature : 0.7,
          maxTokens: typeof model.maxTokens === "number" ? model.maxTokens : 4096,
        },
        toolIds: tools.map((tool) => (tool.toolId as string) || "").filter(Boolean),
        knowledge: ((spec.knowledge as Array<Record<string, unknown>>) || []).map((k) => ({
          id: (k.id as string) || "",
          name: (k.name as string) || "",
          type: (k.type as string) || "document",
          description: strOrNull(k.description),
        })),
        memory: spec.memory
          ? {
              type: strOrNull((spec.memory as Record<string, unknown>).type) || "short-term",
              description: strOrNull((spec.memory as Record<string, unknown>).description),
            }
          : undefined,
        workflow: ((spec.workflow as Array<Record<string, unknown>>) || []).map((w) => ({
          id: (w.id as string) || "",
          type: (w.type as string) || "reasoning",
          name: (w.name as string) || "",
          description: strOrNull(w.description),
          toolId: strOrNull(w.toolId),
        })),
        triggers: ((spec.triggers as Array<Record<string, unknown>>) || []).map((tr) => ({
          type: (tr.type as string) || "manual",
          config: strOrNull(tr.config),
        })),
        output: spec.output
          ? {
              format: strOrNull((spec.output as Record<string, unknown>).format) || "text",
              description: strOrNull((spec.output as Record<string, unknown>).description),
            }
          : undefined,
        permissions: {
          mode: permMode as "read-only" | "read-create" | "read-modify" | "full-access",
          requiresApproval: ((perm.requiresApproval as string[]) || []).filter(
            (item) => typeof item === "string" && item.trim() !== "",
          ),
        },
        guardrails: ((spec.guardrails as string[]) || []).filter(
          (g) => typeof g === "string" && g.trim() !== "",
        ),
        approvalRules: ((spec.approvalRules as string[]) || []).filter(
          (r) => typeof r === "string" && r.trim() !== "",
        ),
        status: "draft",
      });

      navigate(`/agent/${agentId}`);
    } catch (err) {
      console.error("[CreateAgent] Failed to save agent:", err);
      setError(err instanceof Error ? err.message : t.create.errorSave);
    } finally {
      setIsSaving(false);
    }
  }, [specification, user, createAgent, navigate, t.create.errorSave]);

  return (
    <div className="min-h-screen bg-background">
      <AppSidebar />
      <main className="ml-64 min-h-screen">
        <div className="mx-auto max-w-3xl px-8 py-10">
          {/* Back button */}
          <motion.button
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            onClick={() => navigate("/dashboard")}
            className="mb-6 flex items-center gap-2 text-sm text-muted-foreground transition-colors hover:text-foreground"
          >                    <ArrowLeft className="h-4 w-4" />
            {t.create.back}
          </motion.button>

          <AnimatePresence mode="wait">
            {/* ── Step: Input ── */}
            {step === "input" && (
              <motion.div
                key="input"
                initial={{ opacity: 0, y: 16 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -16 }}
                transition={{ duration: 0.4 }}
              >
                <div className="mb-8">
                  <h1 className="text-2xl font-bold tracking-tight">
                    {t.create.title}
                  </h1>
                  <p className="mt-2 text-muted-foreground">
                    {t.create.subtitle}
                  </p>
                </div>

                <div className="rounded-2xl border border-border/60 bg-card p-6">
                  <label className="mb-3 block text-sm font-medium">
                    {t.create.label}
                  </label>
                  <textarea
                    value={prompt}
                    onChange={(e) => setPrompt(e.target.value)}
                    placeholder={t.create.placeholder}
                    rows={6}
                    className="w-full resize-none rounded-xl border border-border bg-background px-4 py-3 text-sm leading-relaxed placeholder:text-muted-foreground/50 focus:border-primary/50 focus:outline-none focus:ring-2 focus:ring-primary/20"
                  />

                  {error && (
                    <div className="mt-3 rounded-lg bg-destructive/10 p-3 text-xs text-destructive">
                      {error}
                    </div>
                  )}

                  {feasibility && (
                    <div className="mt-3 rounded-xl border border-amber-500/30 bg-amber-500/5 p-4 text-left">
                      <p className="flex items-center gap-2 text-xs font-semibold text-amber-600 dark:text-amber-400">
                        <AlertTriangle className="h-3.5 w-3.5" />
                        {FEASIBILITY_LABEL[feasibility.classification] ??
                          feasibility.classification}
                      </p>
                      <p className="mt-2 text-xs font-medium">
                        “{feasibility.request}”
                      </p>
                      <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                        {feasibility.reason}
                      </p>
                      {feasibility.missingCapabilities.length > 0 && (
                        <p className="mt-2 text-[11px] text-muted-foreground">
                          Missing capability: {feasibility.missingCapabilities.join(", ")}
                        </p>
                      )}
                      {feasibility.nextStep && (
                        <p className="mt-1 text-[11px] text-muted-foreground">
                          Next step: {feasibility.nextStep}
                        </p>
                      )}
                    </div>
                  )}

                  <div className="mt-4 flex items-center justify-between">
                    <p className="text-xs text-muted-foreground/60">
                      {prompt.length > 0 ? t.create.charCount(prompt.length) : t.create.charHint}
                    </p>
                    <button
                      onClick={handleAnalyze}
                      disabled={!prompt.trim()}
                      className="inline-flex items-center gap-2 rounded-xl bg-primary px-5 py-2.5 text-sm font-semibold text-primary-foreground transition-all hover:bg-primary/90 disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      <Sparkles className="h-4 w-4" />
                      {t.create.letsGo}
                    </button>
                  </div>
                </div>

                {/* Example prompts */}
                <div className="mt-8">
                  <p className="mb-3 text-xs font-medium uppercase tracking-wider text-muted-foreground/60">
                    {t.create.examples}
                  </p>
                  <div className="grid gap-2 sm:grid-cols-2">
                    {getExamplePrompts(t).map((ex) => (
                      <button
                        key={ex.label}
                        onClick={() => setPrompt(ex.prompt)}
                        className="rounded-xl border border-border/60 bg-card p-4 text-left transition-all hover:border-primary/30 hover:bg-card hover:shadow-sm"
                      >
                        <p className="text-xs font-medium text-primary/80">{ex.label}</p>
                        <p className="mt-1 text-xs text-muted-foreground line-clamp-2">
                          {ex.prompt}
                        </p>
                      </button>
                    ))}
                  </div>
                </div>
              </motion.div>
            )}

            {/* ── Step: Analyzing ── */}
            {(step === "analyzing" || step === "generating") && (
              <motion.div
                key="analyzing"
                initial={{ opacity: 0, y: 16 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -16 }}
                transition={{ duration: 0.4 }}
                className="flex flex-col items-center py-20"
              >
                <div className="relative">
                  <div className="absolute inset-0 animate-ping rounded-full bg-primary/20" />
                  <div className="relative flex h-16 w-16 items-center justify-center rounded-full bg-primary/10">
                    <Loader2 className="h-8 w-8 animate-spin text-primary" />
                  </div>
                </div>
                <h2 className="mt-6 text-lg font-semibold">
                  {step === "analyzing" ? t.create.thinking : t.create.building}
                </h2>
                <p className="mt-2 text-sm text-muted-foreground">
                  {step === "analyzing"
                    ? t.create.thinkingDesc
                    : t.create.buildingDesc}
                </p>

                <div className="mt-8 w-full max-w-sm space-y-3">
                  {t.create.steps.map(
                    (item, i) => (
                      <motion.div
                        key={item}
                        initial={{ opacity: 0, x: -8 }}
                        animate={{ opacity: 1, x: 0 }}
                        transition={{ delay: i * 0.5 }}
                        className="flex items-center gap-3 text-sm text-muted-foreground"
                      >
                        <motion.div
                          initial={{ scale: 0 }}
                          animate={{ scale: 1 }}
                          transition={{ delay: i * 0.5 + 0.3 }}
                        >
                          <Check className="h-4 w-4 text-primary" />
                        </motion.div>
                        {item}
                      </motion.div>
                    ),
                  )}
                </div>
              </motion.div>
            )}

            {/* ── Step: Clarifying ── */}
            {step === "clarifying" && (
              <motion.div
                key="clarifying"
                initial={{ opacity: 0, y: 16 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -16 }}
                transition={{ duration: 0.4 }}
              >
                <div className="mb-8">                    <div className="mb-3 inline-flex items-center gap-2 rounded-full bg-primary/10 px-3 py-1 text-xs font-medium text-primary">
                    <MessageSquare className="h-3.5 w-3.5" />
                    {t.create.clarifyBadge}
                  </div>
                  <h1 className="text-2xl font-bold tracking-tight">
                    {t.create.clarifyTitle}
                  </h1>
                  <p className="mt-2 text-muted-foreground">
                    {t.create.clarifyDesc}
                  </p>
                </div>

                {analysis && (
                  <div className="mb-6 rounded-xl border border-border/60 bg-card p-5">
                    <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground/60">
                      {t.create.understood}
                    </p>
                    <p className="mt-2 text-sm">{analysis.goal}</p>
                    {analysis.requiredTools.length > 0 && (
                      <div className="mt-3 flex flex-wrap gap-2">
                        {analysis.requiredTools.map((tool) => (
                          <span
                            key={tool}
                            className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2.5 py-1 text-[11px] font-medium text-primary"
                          >
                            <Wrench className="h-3 w-3" />
                            {tool}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                <div className="space-y-4">
                  {questions.map((q, i) => (
                    <div key={i} className="rounded-xl border border-border/60 bg-card p-5">
                      <label className="mb-2 block text-sm font-medium">
                        {q.question}
                      </label>
                      <p className="mb-3 text-xs text-muted-foreground/70">
                        {q.context}
                      </p>
                      <input
                        type="text"
                        value={answers[i] || ""}
                        onChange={(e) => setAnswers({ ...answers, [i]: e.target.value })}
                        placeholder="Your answer..."
                        className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm placeholder:text-muted-foreground/50 focus:border-primary/50 focus:outline-none focus:ring-2 focus:ring-primary/20"
                      />
                    </div>
                  ))}
                </div>

                <div className="mt-6 flex items-center justify-end gap-3">
                  <button
                    onClick={() => handleGenerateSpec()}
                    className="inline-flex items-center gap-2 rounded-xl border border-border bg-card px-4 py-2.5 text-sm font-medium transition-all hover:bg-accent"
                  >
                    {t.create.skip}
                  </button>
                  <button
                    onClick={handleSubmitAnswers}
                    className="inline-flex items-center gap-2 rounded-xl bg-primary px-5 py-2.5 text-sm font-semibold text-primary-foreground transition-all hover:bg-primary/90"
                  >
                    {t.create.continue}
                    <ArrowRight className="h-4 w-4" />
                  </button>
                </div>
              </motion.div>
            )}

            {/* ── Step: Review ── */}
            {step === "review" && specification && (
              <motion.div
                key="review"
                initial={{ opacity: 0, y: 16 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -16 }}
                transition={{ duration: 0.4 }}
              >                  <div className="mb-8">
                  <div className="mb-3 inline-flex items-center gap-2 rounded-full bg-emerald-500/10 px-3 py-1 text-xs font-medium text-emerald-600 dark:text-emerald-400">
                    <Check className="h-3.5 w-3.5" />
                    {t.create.lookingGood}
                  </div>
                  <h1 className="text-2xl font-bold tracking-tight">
                    {String(specification.name || "New Agent")}
                  </h1>
                  <p className="mt-2 text-muted-foreground">
                    {String(specification.description || "")}
                  </p>
                </div>

                {/* Goal & Instructions */}
                <SpecSection icon={Bot} title="Goal">
                  <p className="text-sm leading-relaxed">{String(specification.goal || "")}</p>
                </SpecSection>

                <SpecSection icon={Info} title="Instructions">
                  <p className="text-sm leading-relaxed whitespace-pre-wrap">
                    {String(specification.instructions || "")}
                  </p>
                </SpecSection>

                {/* Tools */}
                <SpecSection icon={Wrench} title="Tools">
                  <div className="space-y-2">
                    {(specification.tools as Array<Record<string, unknown>>)?.map((tool, i) => (
                      <div key={i} className="flex items-center gap-3 rounded-lg bg-muted/50 p-3">
                        <Wrench className="h-4 w-4 text-primary" />
                        <div>
                          <p className="text-sm font-medium">{String(tool.toolName || "")}</p>
                          <p className="text-xs text-muted-foreground">ID: {String(tool.toolId || "")}</p>
                        </div>
                      </div>
                    ))}
                    {(!specification.tools || (specification.tools as Array<unknown>).length === 0) && (
                      <p className="text-sm text-muted-foreground/60">No tools required</p>
                    )}
                  </div>
                </SpecSection>

                {/* Knowledge */}
                <SpecSection icon={BookOpen} title="Knowledge Sources">
                  <div className="space-y-2">
                    {(specification.knowledge as Array<Record<string, unknown>>)?.map((k, i) => (
                      <div key={i} className="flex items-center gap-3 rounded-lg bg-muted/50 p-3">
                        <BookOpen className="h-4 w-4 text-blue-600 dark:text-blue-400" />
                        <div>
                          <p className="text-sm font-medium">{String(k.name || "")}</p>
                          <p className="text-xs text-muted-foreground">{String(k.description || k.type || "")}</p>
                        </div>
                      </div>
                    ))}
                    {(!specification.knowledge || (specification.knowledge as Array<unknown>).length === 0) && (
                      <p className="text-sm text-muted-foreground/60">No knowledge sources</p>
                    )}
                  </div>
                </SpecSection>

                {/* Workflow */}
                <SpecSection icon={Workflow} title="Workflow">
                  <div className="relative space-y-0">
                    {(specification.workflow as Array<Record<string, unknown>>)?.map((ws, i, arr) => (
                      <div key={i} className="relative flex items-start gap-4 pb-4">
                        <div className="flex flex-col items-center">
                          <div className="flex h-7 w-7 items-center justify-center rounded-full bg-primary/10 text-[11px] font-bold text-primary">
                            {i + 1}
                          </div>
                          {i < arr.length - 1 && (
                            <div className="mt-1 h-full w-px bg-border" />
                          )}
                        </div>
                        <div className="flex-1 pt-0.5">
                          <p className="text-sm font-medium">{String(ws.name || "")}</p>
                          <p className="text-xs text-muted-foreground">{String(ws.description || "")}</p>
                        </div>
                      </div>
                    ))}
                  </div>
                </SpecSection>

                {/* Permissions */}
                <SpecSection icon={Shield} title="Permissions & Guardrails">
                  <div className="space-y-3">
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-medium text-muted-foreground">{t.create.accessMode}</span>
                      <span className="inline-flex rounded-full bg-primary/10 px-2.5 py-1 text-[11px] font-medium text-primary">
                        {String((specification.permissions as Record<string, unknown>)?.mode || "read-only")}
                      </span>
                    </div>

                    {Array.isArray((specification.permissions as Record<string, unknown>)?.requiresApproval) &&
                      ((specification.permissions as Record<string, unknown>).requiresApproval as string[])
                        .length > 0 && (
                        <div className="rounded-lg bg-amber-500/10 p-3">
                          <p className="flex items-center gap-2 text-xs font-medium text-amber-600 dark:text-amber-400">
                            <AlertTriangle className="h-3.5 w-3.5" />
                            {t.create.approvalFor}
                          </p>
                          <ul className="mt-1.5 space-y-1">
                            {(
                              (specification.permissions as Record<string, unknown>)
                                .requiresApproval as string[]
                            ).map((item, i) => (
                              <li key={i} className="text-xs text-muted-foreground">
                                • {item}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}

                    {(specification.guardrails as string[])?.length > 0 && (
                      <div>
                        <p className="mb-2 text-xs font-medium text-muted-foreground">{t.create.guardrailsLabel}</p>
                        <ul className="space-y-1">
                          {(specification.guardrails as string[]).map((g, i) => (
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
                </SpecSection>

                {/* JSON Toggle */}
                <div className="mt-6">
                  <button
                    onClick={() => setIsExpanded(!isExpanded)}
                    className="flex items-center gap-2 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
                  >
                    {isExpanded ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                    {t.create.viewJson}
                  </button>
                  <AnimatePresence>
                    {isExpanded && (
                      <motion.div
                        initial={{ opacity: 0, height: 0 }}
                        animate={{ opacity: 1, height: "auto" }}
                        exit={{ opacity: 0, height: 0 }}
                        transition={{ duration: 0.3 }}
                        className="overflow-hidden"
                      >
                        <pre className="mt-3 max-h-96 overflow-auto rounded-xl border border-border/60 bg-muted/30 p-4 text-xs leading-relaxed">
                          {JSON.stringify(specification, null, 2)}
                        </pre>
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>

                {/* Save error */}
                {error && (
                  <div className="mt-6 rounded-xl bg-destructive/10 p-4 text-sm text-destructive">
                    {error}
                  </div>
                )}

                {/* Actions */}
                <div className="mt-8 flex items-center justify-between">
                  <button
                    onClick={() => {
                      setStep("input");
                      setSpecification(null);
                      setAnalysis(null);
                    }}
                    className="inline-flex items-center gap-2 rounded-xl border border-border bg-card px-4 py-2.5 text-sm font-medium transition-all hover:bg-accent"
                  >
                    <ArrowLeft className="h-4 w-4" />
                    {t.create.startOver}
                  </button>
                  <button
                    onClick={handleSaveAgent}
                    disabled={isSaving}
                    className="inline-flex items-center gap-2 rounded-xl bg-primary px-6 py-3 text-sm font-semibold text-primary-foreground shadow-lg shadow-primary/20 transition-all hover:bg-primary/90 hover:shadow-xl hover:shadow-primary/25 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {isSaving ? (
                      <>
                        <Loader2 className="h-4 w-4 animate-spin" />
                        {t.create.saving}
                      </>
                    ) : (
                      <>
                        {t.create.saveAgent}
                        <ArrowRight className="h-4 w-4" />
                      </>
                    )}
                  </button>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </main>
    </div>
  );
}

function SpecSection({
  icon: Icon,
  title,
  children,
}: {
  icon: React.ComponentType<{ className?: string }>;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <div className="mt-4 rounded-xl border border-border/60 bg-card p-5">
      <div className="mb-3 flex items-center gap-2">
        <Icon className="h-4 w-4 text-primary" />
        <h3 className="text-sm font-semibold">{title}</h3>
      </div>
      {children}
    </div>
  );
}
