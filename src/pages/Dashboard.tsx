import { useState, useMemo, useEffect, useRef } from "react";
import { useAuth } from "@/hooks/use-auth";
import { AppSidebar } from "@/components/AppSidebar";
import { useLanguage } from "@/lib/i18n";
import { useMutation, useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { useNavigate, useSearchParams } from "react-router";
import { motion } from "framer-motion";
import { Bot, Clock, Zap, ArrowRight, FlaskConical, Search, Sparkles } from "lucide-react";

const statusColors: Record<string, string> = {
  draft: "bg-amber-500/10 text-amber-600 dark:text-amber-400",
  validated: "bg-blue-500/10 text-blue-600 dark:text-blue-400",
  testing: "bg-violet-500/10 text-violet-600 dark:text-violet-400",
  approved: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
  deployed: "bg-primary/10 text-primary",
};

const statusLabels: Record<string, string> = {
  draft: "Draft",
  validated: "Ready",
  testing: "Testing",
  approved: "Approved",
  deployed: "Live",
};

export default function Dashboard() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const { t } = useLanguage();
  const [searchParams] = useSearchParams();
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<string | null>(null);

  // Ownership is resolved server-side from the session: no userId is sent.
  const agents = useQuery(api.agents.list, user ? {} : "skip");
  // Demo workspace profile of the CURRENT user (the query takes no arguments, so
  // a client can never ask about somebody else's workspace).
  const demoWorkspace = useQuery(api.demoWorkspace.current, user ? {} : "skip");
  const activateDemo = useMutation(api.demoWorkspace.activate);
  const demoAttempted = useRef(false);
  const [demoError, setDemoError] = useState<string | null>(null);
  const [demoPending, setDemoPending] = useState(false);
  const [demoRetry, setDemoRetry] = useState(0);
  const demoIntent = searchParams.get("demo") === "1";

  useEffect(() => {
    if (!demoIntent || !user || demoAttempted.current) return;
    demoAttempted.current = true;
    let cancelled = false;
    setDemoPending(true);
    setDemoError(null);
    // Idempotent, owner-scoped and safe to repeat: it provisions the session's
    // OWN demo workspace or returns the existing one. A failure is SURFACED
    // (banner + retry) instead of being silently swallowed (FSA-09).
    activateDemo({})
      .catch((err) => {
        if (!cancelled) setDemoError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setDemoPending(false);
      });
    return () => {
      cancelled = true;
    };
  }, [demoIntent, user, activateDemo, demoRetry]);

  // Retry clears the once-per-session guard and re-runs the provisioning effect.
  const retryDemoActivation = () => {
    demoAttempted.current = false;
    setDemoRetry((n) => n + 1);
  };

  const filteredAgents = useMemo(() => {
    if (!agents) return [];
    return agents.filter((agent: (typeof agents)[number]) => {
      const matchesSearch =
        !search ||
        agent.name.toLowerCase().includes(search.toLowerCase()) ||
        (agent.description || "").toLowerCase().includes(search.toLowerCase()) ||
        (agent.goal || "").toLowerCase().includes(search.toLowerCase());
      const matchesStatus = !statusFilter || agent.status === statusFilter;
      return matchesSearch && matchesStatus;
    });
  }, [agents, search, statusFilter]);

  const totalAgents = agents?.length ?? 0;
  const deployedCount = agents?.filter((a: (typeof agents)[number]) => a.status === "deployed").length ?? 0;
  const draftCount = agents?.filter((a: (typeof agents)[number]) => a.status === "draft").length ?? 0;

  return (
    <div className="min-h-screen bg-background">
      <AppSidebar />
      <main className="ml-64 min-h-screen">
        <div className="mx-auto max-w-5xl px-8 py-10">
          {/* Demo activation failure — visible, with a retry (never swallowed) */}
          {demoIntent && demoError && (
            <motion.div
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              className="mb-6 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-2xl border border-destructive/40 bg-destructive/5 px-5 py-3.5"
            >
              <span className="inline-flex items-center gap-2 text-sm font-semibold text-destructive">
                <FlaskConical className="h-4 w-4" />
                {t.dashboard.demoFailed}
              </span>
              <span className="text-xs text-destructive/90">{demoError}</span>
              <button
                onClick={retryDemoActivation}
                disabled={demoPending}
                className="ml-auto inline-flex items-center gap-2 rounded-xl border border-destructive/40 px-3 py-1.5 text-xs font-medium text-destructive transition-colors hover:bg-destructive/10 disabled:opacity-50"
              >
                {t.dashboard.retry}
              </button>
            </motion.div>
          )}

          {/* Demo workspace (a real, authenticated, isolated workspace) */}
          {demoWorkspace && (
            <motion.div
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.35 }}
              className="mb-6 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-2xl border border-primary/30 bg-primary/5 px-5 py-3.5"
            >
              <span className="inline-flex items-center gap-2 text-sm font-semibold text-primary">
                <FlaskConical className="h-4 w-4" />
                {t.dashboard.demoWorkspaceLabel}
              </span>
              <span className="text-xs text-muted-foreground">
                {demoWorkspace.executionMode === "live"
                  ? t.dashboard.modeLive
                  : t.dashboard.modeDemo}
                {" · "}
                {t.dashboard.runsPerHour(demoWorkspace.policy.runLimitPerHour)}
                {" · "}
                {demoWorkspace.platformCredentialWithheld
                  ? t.dashboard.platformKeyWithheld
                  : t.dashboard.platformKeyEnabled}
                {" · "}
                {t.dashboard.ownAccountNote}
              </span>
            </motion.div>
          )}

          {/*
           * First-user guidance. Shown only while the account has no agents, so
           * a new user learns what AgentAIer is, what Demo/Live mean, and where
           * creation, configuration, testing and deployment live — without a
           * separate onboarding wizard.
           */}
          {totalAgents === 0 && (
            <motion.div
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.35 }}
              className="mb-8 rounded-2xl border border-border/60 bg-card p-5"
            >
              <p className="text-sm font-semibold">{t.dashboard.onboardTitle}</p>
              <ul className="mt-3 space-y-2 text-sm text-muted-foreground">
                <li>{t.dashboard.onboardWhat}</li>
                <li>{t.dashboard.onboardDemo}</li>
                <li>{t.dashboard.onboardLive}</li>
              </ul>
              <div className="mt-4 flex flex-wrap gap-2">
                <button
                  onClick={() => navigate("/agent/create")}
                  className="inline-flex items-center gap-2 rounded-xl bg-primary px-3.5 py-2 text-xs font-semibold text-primary-foreground transition-colors hover:bg-primary/90"
                >
                  {t.dashboard.onboardCreate}
                </button>
                <button
                  onClick={() => navigate("/settings")}
                  className="inline-flex items-center gap-2 rounded-xl border border-border px-3.5 py-2 text-xs font-medium transition-colors hover:bg-accent"
                >
                  {t.dashboard.onboardSettings}
                </button>
                <button
                  onClick={() => navigate("/tools")}
                  className="inline-flex items-center gap-2 rounded-xl border border-border px-3.5 py-2 text-xs font-medium transition-colors hover:bg-accent"
                >
                  {t.dashboard.onboardTools}
                </button>
              </div>
              <p className="mt-3 text-[11px] text-muted-foreground">
                {t.dashboard.onboardTest} → {t.dashboard.onboardDeploy}
              </p>
            </motion.div>
          )}

          {/* Header */}
          <motion.div
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.4 }}
            className="flex items-start justify-between"
          >
            <div>
              <h1 className="text-2xl font-bold tracking-tight">
                {t.dashboard.title}
              </h1>
              <p className="mt-1 text-sm text-muted-foreground">
                {totalAgents === 0
                  ? t.dashboard.subtitleZero
                  : t.dashboard.subtitleN(totalAgents)}
              </p>
            </div>
            <button
              onClick={() => navigate("/agent/create")}
              className="inline-flex items-center gap-2 rounded-2xl bg-primary px-5 py-2.5 text-sm font-semibold text-primary-foreground shadow-md shadow-primary/15 transition-all hover:bg-primary/90 hover:shadow-lg hover:shadow-primary/20"
            >
              <Sparkles className="h-4 w-4" />
              {t.dashboard.newAgent}
            </button>
          </motion.div>

          {/* Stats */}
          <motion.div
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.4, delay: 0.05 }}
            className="mt-6 grid gap-4 sm:grid-cols-3"
          >
            <div className="rounded-2xl border border-border/60 bg-card p-5">
              <div className="flex items-center gap-3">
                <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-primary/10 text-primary">
                  <Bot className="h-4.5 w-4.5" />
                </div>
                <div>
                  <p className="text-2xl font-bold">{totalAgents}</p>
                  <p className="text-xs text-muted-foreground">{t.dashboard.total}</p>
                </div>
              </div>
            </div>
            <div className="rounded-2xl border border-border/60 bg-card p-5">
              <div className="flex items-center gap-3">
                <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-emerald-500/10 text-emerald-600 dark:text-emerald-400">
                  <Zap className="h-4.5 w-4.5" />
                </div>
                <div>
                  <p className="text-2xl font-bold">{deployedCount}</p>
                  <p className="text-xs text-muted-foreground">{t.dashboard.live}</p>
                </div>
              </div>
            </div>
            <div className="rounded-2xl border border-border/60 bg-card p-5">
              <div className="flex items-center gap-3">
                <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-amber-500/10 text-amber-600 dark:text-amber-400">
                  <Clock className="h-4.5 w-4.5" />
                </div>
                <div>
                  <p className="text-2xl font-bold">{draftCount}</p>
                  <p className="text-xs text-muted-foreground">{t.dashboard.drafts}</p>
                </div>
              </div>
            </div>
          </motion.div>

          {/* Search & Filter */}
          {totalAgents > 0 && (
            <motion.div
              initial={{ opacity: 0, y: 12 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.4, delay: 0.1 }}
              className="mt-6 flex items-center gap-3"
            >
              <div className="relative flex-1">
                <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground/50" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={t.dashboard.searchPlaceholder}
                  className="w-full rounded-xl border border-border bg-card py-2.5 pl-10 pr-4 text-sm placeholder:text-muted-foreground/50 focus:border-primary/50 focus:outline-none focus:ring-2 focus:ring-primary/20"
                />
              </div>
              <div className="flex items-center gap-1.5">
                {[                    { key: null, label: t.dashboard.filterAll },
                  { key: "draft", label: t.dashboard.filterDrafts },
                  { key: "deployed", label: t.dashboard.filterLive },
                ].map((filter) => (
                  <button
                    key={filter.key ?? "all"}
                    onClick={() => setStatusFilter(filter.key)}
                    className={`rounded-xl px-3 py-2 text-xs font-medium transition-all ${
                      statusFilter === filter.key
                        ? "bg-primary/10 text-primary"
                        : "text-muted-foreground hover:bg-accent"
                    }`}
                  >
                    {filter.label}
                  </button>
                ))}
              </div>
            </motion.div>
          )}

          {/* Agent List */}
          <motion.div
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.4, delay: 0.15 }}
            className="mt-6"
          >
            {agents === undefined ? (
              <div className="space-y-3">
                {[1, 2, 3].map((i) => (
                  <div key={i} className="h-24 animate-pulse rounded-2xl bg-muted" />
                ))}
              </div>
            ) : agents.length === 0 ? (
              <div className="rounded-2xl border-2 border-dashed border-border/80 bg-card/50 p-16 text-center">
                <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-primary/10 text-primary">
                  <Bot className="h-7 w-7" />
                </div>
                <p className="mt-4 text-base font-semibold">{t.dashboard.emptyTitle}</p>
                <p className="mt-1 text-sm text-muted-foreground">
                  {t.dashboard.emptyDesc}
                </p>
                <button
                  onClick={() => navigate("/agent/create")}
                  className="mt-5 inline-flex items-center gap-2 rounded-2xl bg-primary px-5 py-2.5 text-sm font-semibold text-primary-foreground shadow-md shadow-primary/15 transition-all hover:bg-primary/90"
                >
                  <Sparkles className="h-4 w-4" />
                  {t.dashboard.emptyCta}
                </button>
              </div>
            ) : filteredAgents.length === 0 ? (
              <div className="rounded-2xl border border-border/60 bg-card p-12 text-center">
                <Search className="mx-auto h-8 w-8 text-muted-foreground/40" />
                <p className="mt-3 text-sm font-medium text-muted-foreground">
                  {t.dashboard.noResults}
                </p>
                <p className="mt-1 text-xs text-muted-foreground/70">
                  {t.dashboard.noResultsDesc}
                </p>
              </div>
            ) : (
              <div className="space-y-3">
                {filteredAgents.map((agent: (typeof agents)[number], i: number) => (
                  <motion.div
                    key={agent._id}
                    initial={{ opacity: 0, y: 8 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ delay: 0.03 * i }}
                    className="group flex cursor-pointer items-center justify-between rounded-2xl border border-border/60 bg-card p-5 transition-all hover:border-primary/20 hover:shadow-md"
                    onClick={() => navigate(`/agent/${agent._id}`)}
                  >
                    <div className="flex items-center gap-4">
                      <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-primary/10 text-primary transition-colors group-hover:bg-primary group-hover:text-primary-foreground">
                        <Bot className="h-5 w-5" />
                      </div>
                      <div>
                        <p className="font-semibold">{agent.name}</p>
                        <p className="mt-0.5 text-xs text-muted-foreground line-clamp-1">
                          {agent.description || agent.goal}
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-3">
                      <span className="text-xs text-muted-foreground/50">
                        {t.dashboard.tools(agent.toolIds.length)}
                      </span>
                      <span
                        className={`inline-flex items-center rounded-full px-2.5 py-1 text-[11px] font-medium ${statusColors[agent.status] || "bg-muted text-muted-foreground"}`}
                      >
                        {statusLabels[agent.status] || agent.status}
                      </span>
                      <ArrowRight className="h-4 w-4 text-muted-foreground/30 transition-all group-hover:translate-x-0.5 group-hover:text-primary" />
                    </div>
                  </motion.div>
                ))}
              </div>
            )}
          </motion.div>
        </div>
      </main>
    </div>
  );
}
