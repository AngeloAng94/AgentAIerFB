import { useEffect, useState } from "react";
import { AppSidebar } from "@/components/AppSidebar";
import { useLanguage } from "@/lib/i18n";
import { useQuery, useMutation } from "convex/react";
import { api } from "@/convex/_generated/api";
import { useNavigate } from "react-router";
import { motion } from "framer-motion";
import {
  ArrowRight,
  Globe,
  Info,
  Wrench,
  Clock,
  Cloud,
  Mail,
  Shield,
  CheckCircle2,
  XCircle,
} from "lucide-react";

const categoryIcons: Record<string, React.ReactNode> = {
  Web: <Globe className="h-5 w-5" />,
  API: <Wrench className="h-5 w-5" />,
  Automation: <Clock className="h-5 w-5" />,
  Cloud: <Cloud className="h-5 w-5" />,
  Communication: <Mail className="h-5 w-5" />,
};

const riskColors: Record<string, string> = {
  read: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
  low: "bg-blue-500/10 text-blue-600 dark:text-blue-400",
  medium: "bg-amber-500/10 text-amber-600 dark:text-amber-400",
  high: "bg-orange-500/10 text-orange-600 dark:text-orange-400",
  critical: "bg-red-500/10 text-red-600 dark:text-red-400",
};

export default function Tools() {
  const tools = useQuery(api.tools.list);
  const seedTools = useMutation(api.seed.seedTools);
  const { t } = useLanguage();
  const navigate = useNavigate();
  const [seedError, setSeedError] = useState<string | null>(null);

  // Seed tools on first load. A failure is surfaced, never swallowed (FSA-09):
  // an empty registry used to look like "there are no tools".
  useEffect(() => {
    let cancelled = false;
    seedTools().catch((err) => {
      if (!cancelled) setSeedError(err instanceof Error ? err.message : String(err));
    });
    return () => {
      cancelled = true;
    };
  }, [seedTools]);

  type ToolRow = NonNullable<typeof tools>[number];
  const grouped = (tools ?? []).reduce<Record<string, ToolRow[]>>((acc, tool) => {
    const bucket = acc[tool.category] ?? [];
    bucket.push(tool);
    acc[tool.category] = bucket;
    return acc;
  }, {});

  return (
    <div className="min-h-screen bg-background">
      <AppSidebar />
      <main className="ml-64 min-h-screen">
        <div className="mx-auto max-w-5xl px-8 py-10">
          {/* Header */}
          <motion.div
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
          >
            <h1 className="text-2xl font-bold tracking-tight">{t.toolsPage.title}</h1>
            <p className="mt-1 text-sm text-muted-foreground">
              {t.toolsPage.subtitle}
            </p>
          </motion.div>

          {seedError && (
            <p className="mt-4 rounded-xl bg-destructive/10 p-3 text-xs text-destructive">
              {t.toolsPage.seedFailed}: {seedError}
            </p>
          )}

          {/* Truthful scope: this page is a catalog, not a configuration editor. */}
          <motion.div
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.03 }}
            className="mt-6 flex flex-wrap items-start gap-3 rounded-2xl border border-border/60 bg-muted/30 p-4"
          >
            <Info className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
            <p className="flex-1 text-xs leading-relaxed text-muted-foreground">
              {t.toolsPage.readOnlyNotice}
            </p>
            <button
              onClick={() => navigate("/dashboard")}
              className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-[11px] font-medium transition-colors hover:bg-accent"
            >
              {t.toolsPage.openAgents}
              <ArrowRight className="h-3 w-3" />
            </button>
          </motion.div>

          {/* Stats */}
          <motion.div
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.05 }}
            className="mt-6 flex items-center gap-4"
          >
            <span className="rounded-full bg-primary/10 px-3 py-1 text-xs font-medium text-primary">
              {t.toolsPage.toolsLabel(tools?.length ?? 0)}
            </span>
            <span className="rounded-full bg-muted px-3 py-1 text-xs font-medium text-muted-foreground">
              {t.toolsPage.categoriesLabel(Object.keys(grouped).length)}
            </span>
          </motion.div>

          {tools === undefined ? (
            <div className="mt-8 space-y-4">
              {[1, 2, 3].map((i) => (
                <div key={i} className="h-32 animate-pulse rounded-xl bg-muted" />
              ))}
            </div>
          ) : (
            <div className="mt-8 space-y-8">
              {Object.entries(grouped).map(([category, categoryTools]) => (
                <motion.div
                  key={category}
                  initial={{ opacity: 0, y: 12 }}
                  animate={{ opacity: 1, y: 0 }}
                >
                  <div className="mb-4 flex items-center gap-2">
                    <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-primary/10 text-primary">
                      {categoryIcons[category] || <Wrench className="h-4 w-4" />}
                    </div>
                    <h2 className="text-base font-semibold">{category}</h2>
                    <span className="text-xs text-muted-foreground/60">
                      {t.toolsPage.toolsLabel(categoryTools.length)}
                    </span>
                  </div>

                  <div className="grid gap-3 sm:grid-cols-2">
                    {categoryTools.map((tool) => (
                      <div
                        key={tool._id}
                        className="group rounded-xl border border-border/60 bg-card p-5 transition-all hover:border-primary/20 hover:shadow-md"
                      >
                        <div className="flex items-start justify-between">
                          <div>
                            <h3 className="text-sm font-semibold">{tool.name}</h3>
                            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                              {tool.description}
                            </p>
                          </div>
                          {tool.enabled ? (
                            <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-500" />
                          ) : (
                            <XCircle className="h-4 w-4 shrink-0 text-muted-foreground/40" />
                          )}
                        </div>

                        <div className="mt-3 flex flex-wrap items-center gap-2">
                          <span
                            className={`inline-flex rounded-full px-2 py-0.5 text-[10px] font-medium ${riskColors[tool.riskLevel] || "bg-muted text-muted-foreground"}`}
                          >
                            {tool.riskLevel}
                          </span>

                          {tool.requiresApproval && (
                            <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/10 px-2 py-0.5 text-[10px] font-medium text-amber-600 dark:text-amber-400">
                              <Shield className="h-2.5 w-2.5" />
                              {t.toolsPage.requiresApproval}
                            </span>
                          )}

                          {/* Product truth: does this tool really execute here? */}
                          <span
                            className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                              tool.executable
                                ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                                : "bg-muted text-muted-foreground"
                            }`}
                          >
                            {tool.executable ? t.toolsPage.executable : t.toolsPage.demoOnly}
                          </span>

                          <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] text-muted-foreground">
                            {t.toolsPage.executor}: {tool.executor || "mock"}
                          </span>

                          {tool.isBuiltin && (
                            <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                              {t.toolsPage.builtin}
                            </span>
                          )}
                        </div>

                        {/* Configuration requirement: what Live Mode still needs */}
                        {!tool.executable && (
                          <p className="mt-2 text-[11px] leading-relaxed text-muted-foreground/80">
                            {t.toolsPage.needsConfiguration}
                          </p>
                        )}

                        {/* Permissions */}
                        {tool.permissions.length > 0 && (
                          <div className="mt-3 flex flex-wrap gap-1">
                            {tool.permissions.map((perm: string, pi: number) => (
                              <span
                                key={pi}
                                className="rounded bg-muted/60 px-1.5 py-0.5 text-[10px] text-muted-foreground"
                              >
                                {perm}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </motion.div>
              ))}
            </div>
          )}
        </div>
      </main>
    </div>
  );
}
