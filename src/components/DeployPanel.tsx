import { useMemo, useState } from "react";
import { useAction, useMutation, useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { useNavigate } from "react-router";
import { toast } from "sonner";
import {
  AlertTriangle,
  BookOpen,
  Check,
  CheckCircle2,
  Copy,
  Download,
  ExternalLink,
  FileCode2,
  KeyRound,
  Loader2,
  Package,
  Play,
  RefreshCw,
  Rocket,
  ShieldCheck,
  Upload,
  XCircle,
} from "lucide-react";
import type { Id } from "@/convex/_generated/dataModel";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { useSafeAction } from "@/hooks/use-safe-action";
import type { ReadinessReport } from "@/lib/agent/readiness";
import type { ConfigRequirement, PackageToolRequirement } from "@/lib/agent/portable";
import type { GeneratedGuide } from "@/lib/agent/guide";

/**
 * Deploy & Integrate — the deployment surface of an agent.
 *
 * Every value shown here comes from a REAL persisted deployment/version (no
 * UI-only state): the readiness/requirements come from the same
 * Specification → Validation → Resolution → Compiler pipeline the runtime uses,
 * the invocation endpoint is the real `/v1/deployments/{id}/run` route, and the
 * documentation is generated from the pinned specification.
 */

const ENVIRONMENTS = ["production", "staging", "development"] as const;

interface DeploymentDoc {
  _id: Id<"deployments">;
  name: string;
  environment: string;
  status: string;
  mode: string;
  agentVersion: number;
  endpointPath: string;
  webhookPath: string;
  lastError?: { code: string; message: string } | null;
}

interface KeyView {
  _id: Id<"apiKeys">;
  name: string;
  masked: string;
  status: string;
}

interface PreflightView {
  version: number;
  mode: string;
  ok: boolean;
  errorCode: string | null;
  errors: string[];
  requiredTools: PackageToolRequirement[];
  requirements: ConfigRequirement[];
  readiness: ReadinessReport;
  canDeploy: boolean;
}

interface VersionRow {
  _id: Id<"agentVersions">;
  version: number;
  note?: string;
}

const statusStyle: Record<string, string> = {
  deployed: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
  disabled: "bg-muted text-muted-foreground",
  failed: "bg-destructive/10 text-destructive",
};

function download(fileName: string, content: string, type = "application/json") {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.click();
  URL.revokeObjectURL(url);
}

function copy(text: string) {
  navigator.clipboard.writeText(text).then(
    () => toast.success("Copied to clipboard"),
    () => toast.error("Could not copy"),
  );
}

function SectionCard({
  icon: Icon,
  title,
  action,
  children,
}: {
  icon: typeof Rocket;
  title: string;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="rounded-2xl border border-border/60 bg-card p-5">
      <div className="mb-3 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Icon className="h-4 w-4 text-primary" />
          <h3 className="text-sm font-semibold">{title}</h3>
        </div>
        {action}
      </div>
      {children}
    </div>
  );
}

function Row({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4 border-b border-border/40 py-2 last:border-0">
      <span className="text-xs text-muted-foreground">{label}</span>
      <span className="max-w-[70%] text-right text-xs font-medium break-words">{value}</span>
    </div>
  );
}

export function DeployPanel({ agentId }: { agentId: Id<"agents"> }) {
  const navigate = useNavigate();

  const deployments = useQuery(api.deployments.listByAgent, { agentId }) as
    | DeploymentDoc[]
    | undefined;
  const versions = useQuery(api.agents.listVersions, { agentId }) as VersionRow[] | undefined;

  const [environment, setEnvironment] = useState<string>("production");
  const [version, setVersion] = useState<number | undefined>(undefined);
  const [selectedId, setSelectedId] = useState<Id<"deployments"> | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  // Destructive rows are confirmed in-app instead of `window.confirm` (FSA-09).
  const [confirmRemoveId, setConfirmRemoveId] = useState<Id<"deployments"> | null>(null);
  const [confirmRevokeId, setConfirmRevokeId] = useState<Id<"apiKeys"> | null>(null);
  const removeAction = useSafeAction();
  const revokeAction = useSafeAction();
  const destructiveBusy = removeAction.busy || revokeAction.busy;
  const [newKey, setNewKey] = useState<string | null>(null);
  const [importReport, setImportReport] = useState<string | null>(null);
  const [docTab, setDocTab] = useState<"guide" | "user" | "admin" | "developer">("guide");

  const latestVersion = useMemo(
    () => (versions && versions.length > 0 ? Math.max(...versions.map((v) => v.version)) : undefined),
    [versions],
  );
  const targetVersion = version ?? latestVersion;

  const preflight = useQuery(
    api.deployments.preflight,
    targetVersion === undefined ? "skip" : { agentId, version: targetVersion },
  ) as PreflightView | null | undefined;

  const activeId =
    selectedId ?? (deployments && deployments.length > 0 ? deployments[0]._id : undefined);

  const detail = useQuery(
    api.deployments.get,
    activeId ? { deploymentId: activeId } : "skip",
  ) as
    | {
        deployment: DeploymentDoc & {
          _id: Id<"deployments">;
          configuration: { model: string; provider: string; toolCount: number; workflowSteps: number };
          createdAt: number;
          deployedAt: number;
          disabledAt?: number | null;
        };
        pinned: { version: number; isCurrent: boolean; drift: number };
        endpointPath: string;
        webhookPath: string;
        baseUrl: string;
      }
    | null
    | undefined;

  const guide = useQuery(
    api.deployments.documentation,
    activeId ? { deploymentId: activeId } : "skip",
  ) as GeneratedGuide | null | undefined;

  const keys = useQuery(
    api.apiKeys.list,
    activeId ? { deploymentId: activeId } : "skip",
  ) as KeyView[] | undefined;

  const deploy = useMutation(api.deployments.deploy);
  const disable = useMutation(api.deployments.disable);
  const redeploy = useMutation(api.deployments.redeploy);
  const removeDeployment = useMutation(api.deployments.remove);
  const revokeKey = useMutation(api.apiKeys.revoke);
  const createKey = useAction(api.apiKeys.create);
  const rotateKey = useAction(api.apiKeys.rotate);
  const buildPackage = useAction(api.agentPackages.build);
  const dryRun = useAction(api.agentPackages.dryRun);
  const importAgent = useAction(api.agentPackages.importAgent);

  const handleDeploy = async () => {
    setBusy("deploy");
    try {
      const result = await deploy({ agentId, version: targetVersion, environment });
      setSelectedId(result.deploymentId);
      toast.success(
        `${result.created ? "Deployed" : "Redeployed"} v${result.agentVersion} to ${result.environment}`,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Deployment failed");
    } finally {
      setBusy(null);
    }
  };

  const handleDisable = async (deploymentId: Id<"deployments">) => {
    setBusy("disable");
    try {
      await disable({ deploymentId });
      toast.success("Deployment disabled");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not disable");
    } finally {
      setBusy(null);
    }
  };

  const handleRedeploy = async (deploymentId: Id<"deployments">) => {
    setBusy("redeploy");
    try {
      await redeploy({ deploymentId });
      toast.success("Deployment redeployed and re-verified");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not redeploy");
    } finally {
      setBusy(null);
    }
  };

  const handleConfirmRemove = async () => {
    const deploymentId = confirmRemoveId;
    if (!deploymentId) return;
    const result = await removeAction.run(() => removeDeployment({ deploymentId }), {
      successMessage: "Deployment removed",
      silentError: true,
    });
    // The dialog stays open (with the error) until the action succeeds.
    if (result.ok) {
      setSelectedId(null);
      setConfirmRemoveId(null);
    }
  };

  const handleConfirmRevoke = async () => {
    const apiKeyId = confirmRevokeId;
    if (!apiKeyId) return;
    const result = await revokeAction.run(() => revokeKey({ apiKeyId }), {
      successMessage: "API key revoked — it can no longer authenticate",
      silentError: true,
    });
    if (result.ok) setConfirmRevokeId(null);
  };

  const handleCreateKey = async () => {
    if (!activeId) return;
    setBusy("key");
    try {
      const result = await createKey({ deploymentId: activeId, name: "Integration key" });
      setNewKey(result.apiKey);
      toast.success("API key issued — copy it now, it is shown once");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not issue a key");
    } finally {
      setBusy(null);
    }
  };

  const handleRotate = async (apiKeyId: Id<"apiKeys">) => {
    setBusy("key");
    try {
      const result = await rotateKey({ apiKeyId });
      setNewKey(result.apiKey);
      toast.success("Key rotated — the previous key was revoked");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not rotate the key");
    } finally {
      setBusy(null);
    }
  };

  const handleExport = async (deploymentId?: Id<"deployments">) => {
    setBusy("export");
    try {
      const pkg = await buildPackage({
        agentId,
        version: targetVersion,
        ...(deploymentId ? { deploymentId } : {}),
      });
      download(pkg.fileName, pkg.content);
      toast.success(`Exported ${pkg.fileName} (${pkg.files.length} files, secret-free)`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Export failed");
    } finally {
      setBusy(null);
    }
  };

  const handleImportFile = async (file: File) => {
    setBusy("import");
    setImportReport(null);
    try {
      const content = await file.text();
      const report = await dryRun({ content });
      if (!report.valid) {
        setImportReport(`Rejected (${report.errorCode ?? "PACKAGE_INVALID"}): ${report.errors.join(" ")}`);
        toast.error("Package is not valid");
        return;
      }
      const imported = await importAgent({ content });
      toast.success(`Imported "${imported.agentName}" as a new agent`);
      navigate(`/agent/${imported.agentId}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Import failed";
      setImportReport(message);
      toast.error(message);
    } finally {
      setBusy(null);
    }
  };

  const readiness = preflight?.readiness;
  const blockingTools = (preflight?.requiredTools ?? []).filter((t) => t.status !== "ready");

  return (
    <div className="mt-6 space-y-4">
      {/* ── Readiness + deploy controls ── */}
      <SectionCard
        icon={Rocket}
        title="Deploy & Integrate"
        action={
          <span
            className={`rounded-full px-2.5 py-1 text-[10px] font-semibold ${
              preflight?.canDeploy ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400" : "bg-destructive/10 text-destructive"
            }`}
          >
            {preflight?.canDeploy ? "Ready to deploy" : readiness?.summary ?? "Not deployable"}
          </span>
        }
      >
        <div className="space-y-3">
          <div className="flex flex-wrap items-end gap-3">
            <label className="text-xs text-muted-foreground">
              Version
              <select
                value={targetVersion ?? ""}
                onChange={(e) => setVersion(Number(e.target.value))}
                className="ml-2 rounded-lg border border-border bg-background px-3 py-2 text-xs"
              >
                {(versions ?? []).map((v) => (
                  <option key={v._id} value={v.version}>
                    v{v.version}
                    {v.note ? ` — ${v.note}` : ""}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-xs text-muted-foreground">
              Environment
              <select
                value={environment}
                onChange={(e) => setEnvironment(e.target.value)}
                className="ml-2 rounded-lg border border-border bg-background px-3 py-2 text-xs"
              >
                {ENVIRONMENTS.map((env) => (
                  <option key={env} value={env}>
                    {env}
                  </option>
                ))}
              </select>
            </label>
            <button
              onClick={handleDeploy}
              disabled={busy !== null || !preflight?.canDeploy}
              className="inline-flex items-center gap-2 rounded-xl bg-primary px-4 py-2.5 text-xs font-semibold text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
            >
              {busy === "deploy" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Rocket className="h-3.5 w-3.5" />
              )}
              Deploy
            </button>
          </div>

          {readiness && (
            <div className="space-y-2 rounded-xl border border-border/60 bg-muted/20 p-3">
              <div className="flex items-center gap-2">
                {readiness.ready ? (
                  <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                ) : (
                  <XCircle className="h-4 w-4 text-destructive" />
                )}
                <span className="text-xs font-semibold">{readiness.summary}</span>
                <span className="ml-auto text-[10px] text-muted-foreground">
                  {preflight?.mode} mode · v{preflight?.version}
                </span>
              </div>
              {readiness.blockers.length > 0 && (
                <ul className="space-y-1">
                  {readiness.blockers.map((blocker, i) => (
                    <li key={i} className="flex items-center gap-2 text-xs text-destructive">
                      <AlertTriangle className="h-3 w-3" /> {blocker}
                    </li>
                  ))}
                </ul>
              )}
              {blockingTools.length > 0 && (
                <div className="space-y-1">
                  <p className="text-[10px] font-medium text-muted-foreground">Required tools</p>
                  {blockingTools.map((tool) => (
                    <p key={tool.toolId} className="text-xs text-amber-600 dark:text-amber-400">
                      ⚠ {tool.toolName} ({tool.toolId}: {tool.status})
                      {tool.requiredConfiguration && tool.requiredConfiguration.length > 0
                        ? ` — needs ${tool.requiredConfiguration.join(", ")}`
                        : ""}
                    </p>
                  ))}
                </div>
              )}
              {preflight && preflight.errors.length > 0 && (
                <p className="text-[11px] text-destructive">{preflight.errors.join(" ")}</p>
              )}
            </div>
          )}
        </div>
      </SectionCard>

      {/* ── Deployments ── */}
      <SectionCard icon={Package} title="Deployments" action={
        <span className="text-[10px] text-muted-foreground">{deployments?.length ?? 0}</span>
      }>
        {(deployments ?? []).length === 0 && (
          <p className="text-sm text-muted-foreground/60">No deployment yet. Deploy a version above.</p>
        )}
        <div className="space-y-2">
          {(deployments ?? []).map((deployment) => (
            <div
              key={deployment._id}
              className={`rounded-xl border p-3 transition-colors ${
                deployment._id === activeId ? "border-primary/50 bg-primary/[0.03]" : "border-border/60"
              }`}
            >
              <button
                onClick={() => setSelectedId(deployment._id)}
                className="flex w-full items-center gap-3 text-left"
              >
                <span
                  className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                    statusStyle[deployment.status] ?? "bg-muted text-muted-foreground"
                  }`}
                >
                  {deployment.status}
                </span>
                <span className="text-sm font-medium">{deployment.environment}</span>
                <span className="text-xs text-muted-foreground">v{deployment.agentVersion}</span>
                <span className="text-[10px] text-muted-foreground/70">{deployment.mode}</span>
              </button>
              <div className="mt-2 flex flex-wrap gap-2">
                <button
                  onClick={() => handleRedeploy(deployment._id)}
                  disabled={busy !== null}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-[11px] font-medium transition-colors hover:bg-accent disabled:opacity-50"
                >
                  {busy === "redeploy" ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <RefreshCw className="h-3 w-3" />
                  )}
                  Redeploy
                </button>
                {deployment.status !== "disabled" && (
                  <button
                    onClick={() => handleDisable(deployment._id)}
                    disabled={busy !== null || destructiveBusy}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent disabled:opacity-50"
                  >
                    Disable
                  </button>
                )}
                <button
                  onClick={() => {
                    removeAction.clearError();
                    setConfirmRemoveId(deployment._id);
                  }}
                  disabled={busy !== null || destructiveBusy}
                  className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[11px] font-medium text-destructive transition-colors hover:bg-destructive/10 disabled:opacity-50"
                >
                  Remove
                </button>
              </div>
              {deployment.lastError && (
                <p className="mt-2 text-[11px] text-destructive">
                  {deployment.lastError.code}: {deployment.lastError.message}
                </p>
              )}
            </div>
          ))}
        </div>
      </SectionCard>

      {/* ── Integration details for the selected deployment ── */}
      {detail && (
        <>
          <SectionCard icon={ShieldCheck} title="Integration">
            <Row label="Agent" value={detail.deployment.name} />
            <Row label="Version" value={`v${detail.deployment.agentVersion}`} />
            <Row label="Environment" value={detail.deployment.environment} />
            <Row label="Status" value={detail.deployment.status} />
            <Row label="Mode" value={detail.deployment.mode} />
            <Row label="Deployment ID" value={<code className="text-[10px]">{detail.deployment._id}</code>} />
            <Row
              label="Invocation endpoint"
              value={
                <span className="inline-flex items-center gap-2">
                  <code className="text-[10px]">
                    POST {detail.baseUrl}
                    {detail.endpointPath}
                  </code>
                  <button
                    onClick={() => copy(`${detail.baseUrl}${detail.endpointPath}`)}
                    className="text-muted-foreground hover:text-foreground"
                  >
                    <Copy className="h-3 w-3" />
                  </button>
                </span>
              }
            />
            <Row
              label="Webhook"
              value={<code className="text-[10px]">POST {detail.baseUrl}{detail.webhookPath}</code>}
            />
            <Row label="Authentication" value="Authorization: Bearer <deployment API key>" />
          </SectionCard>

          {/* API keys */}
          <SectionCard
            icon={KeyRound}
            title="API authentication"
            action={
              <button
                onClick={handleCreateKey}
                disabled={busy !== null}
                className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-[11px] font-medium transition-colors hover:bg-accent disabled:opacity-50"
              >
                {busy === "key" ? <Loader2 className="h-3 w-3 animate-spin" /> : <KeyRound className="h-3 w-3" />}
                Issue key
              </button>
            }
          >
            {newKey && (
              <div className="mb-3 rounded-xl border border-amber-500/40 bg-amber-500/[0.06] p-3">
                <p className="text-[11px] font-semibold text-amber-600 dark:text-amber-400">
                  Copy this key now — it is shown once and stored only as a hash.
                </p>
                <div className="mt-2 flex items-center gap-2">
                  <code className="flex-1 truncate rounded bg-background px-2 py-1 text-[11px]">{newKey}</code>
                  <button onClick={() => copy(newKey)} className="text-muted-foreground hover:text-foreground">
                    <Copy className="h-3.5 w-3.5" />
                  </button>
                  <button onClick={() => setNewKey(null)} className="text-[11px] text-muted-foreground">
                    Dismiss
                  </button>
                </div>
              </div>
            )}
            {(keys ?? []).length === 0 && (
              <p className="text-sm text-muted-foreground/60">No API key yet.</p>
            )}
            <div className="space-y-2">
              {(keys ?? []).map((key) => (
                <div key={key._id} className="flex items-center gap-3 rounded-xl bg-muted/40 px-3 py-2">
                  <KeyRound className="h-3.5 w-3.5 text-primary/70" />
                  <div className="flex-1">
                    <p className="text-xs font-medium">{key.name}</p>
                    <p className="text-[10px] text-muted-foreground/70">{key.masked}</p>
                  </div>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                      key.status === "active"
                        ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                        : "bg-muted text-muted-foreground"
                    }`}
                  >
                    {key.status}
                  </span>
                  {key.status === "active" && (
                    <button
                      onClick={() => handleRotate(key._id)}
                      disabled={busy !== null}
                      className="text-[11px] text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
                    >
                      Rotate
                    </button>
                  )}
                  {key.status === "active" && (
                    <button
                      onClick={() => {
                        revokeAction.clearError();
                        setConfirmRevokeId(key._id);
                      }}
                      disabled={destructiveBusy}
                      className="text-[11px] text-destructive transition-colors hover:underline disabled:opacity-50"
                    >
                      Revoke
                    </button>
                  )}
                </div>
              ))}
            </div>
          </SectionCard>

          {/* Integration methods */}
          {guide && (
            <SectionCard icon={FileCode2} title="Integration methods">
              <div className="space-y-3">
                {(
                  [
                    ["cURL", guide.integration.curl],
                    ["JavaScript", guide.integration.javascript],
                    ["Python", guide.integration.python],
                  ] as const
                ).map(([label, snippet]) => (
                  <div key={label}>
                    <div className="mb-1 flex items-center justify-between">
                      <span className="text-[11px] font-medium text-muted-foreground">{label}</span>
                      <button
                        onClick={() => copy(snippet)}
                        className="text-[11px] text-muted-foreground hover:text-foreground"
                      >
                        Copy
                      </button>
                    </div>
                    <pre className="max-h-52 overflow-auto rounded-lg bg-muted/40 p-3 text-[10px] leading-4">
                      {snippet}
                    </pre>
                  </div>
                ))}
              </div>
            </SectionCard>
          )}

          {/* Documentation */}
          {guide && (
            <SectionCard
              icon={BookOpen}
              title="Documentation"
              action={
                <div className="flex gap-2">
                  <button
                    onClick={() => download(`${guide.agentName}-v${guide.version}-GUIDE.md`, guide.markdown, "text/markdown")}
                    className="inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground"
                  >
                    <Download className="h-3 w-3" /> GUIDE.md
                  </button>
                  <button
                    onClick={() => download(`${guide.agentName}-v${guide.version}-README.md`, guide.readme, "text/markdown")}
                    className="inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground"
                  >
                    <Download className="h-3 w-3" /> README.md
                  </button>
                </div>
              }
            >
              <div className="mb-3 flex flex-wrap gap-1 border-b border-border">
                {(
                  [
                    ["guide", "Guide"],
                    ["user", "User"],
                    ["admin", "Admin"],
                    ["developer", "Developer"],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    onClick={() => setDocTab(key)}
                    className={`rounded-t-lg px-3 py-1.5 text-[11px] font-medium transition-colors ${
                      docTab === key ? "border-b-2 border-primary text-primary" : "text-muted-foreground"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <pre className="max-h-80 overflow-auto rounded-lg bg-muted/40 p-3 text-[10px] leading-4 whitespace-pre-wrap">
                {docTab === "guide"
                  ? guide.markdown
                  : docTab === "user"
                    ? guide.userMarkdown
                    : docTab === "admin"
                      ? guide.adminMarkdown
                      : guide.developerMarkdown}
              </pre>
              <p className="mt-2 flex items-center gap-2 text-[10px] text-muted-foreground/70">
                <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
                Generated from the pinned specification and this deployment's real configuration.
              </p>
            </SectionCard>
          )}

          {/* Export */}
          <SectionCard
            icon={Package}
            title="Export options"
            action={
              <button
                onClick={() => handleExport(detail.deployment._id)}
                disabled={busy !== null}
                className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-[11px] font-semibold text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
              >
                {busy === "export" ? <Loader2 className="h-3 w-3 animate-spin" /> : <Download className="h-3 w-3" />}
                Download .agentai
              </button>
            }
          >
            <p className="text-xs text-muted-foreground">
              A portable package with the specification, permissions, tools, manifest, an
              <code className="mx-1">.env.example</code>
              template (names only) and the full Agent Guide. It never contains secret values, and can
              be imported into another account.
            </p>
          </SectionCard>
        </>
      )}

      {/* ── Import ── */}
      <SectionCard icon={Upload} title="Import an exported agent">
        <p className="mb-3 text-xs text-muted-foreground">
          Round-trip a <code>.agentai</code> package into a brand-new agent. Existing agents are never
          overwritten.
        </p>
        <label className="inline-flex cursor-pointer items-center gap-2 rounded-xl border border-border px-4 py-2 text-xs font-medium transition-colors hover:bg-accent">
          {busy === "import" ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Upload className="h-3.5 w-3.5" />
          )}
          Choose .agentai file
          <input
            type="file"
            accept=".agentai,.json,application/json"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void handleImportFile(file);
            }}
          />
        </label>
        {importReport && <p className="mt-2 text-[11px] text-destructive">{importReport}</p>}
      </SectionCard>

      {/* ── Destructive confirmations (no window.confirm) ── */}
      <ConfirmDialog
        open={confirmRemoveId !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmRemoveId(null);
        }}
        title="Remove this deployment?"
        description="Its API keys stop authenticating immediately and the endpoint is torn down. Execution history is preserved. This cannot be undone."
        confirmLabel="Remove deployment"
        destructive
        busy={removeAction.busy}
        onConfirm={handleConfirmRemove}
      />
      {removeAction.error && confirmRemoveId !== null && (
        <p className="text-[11px] text-destructive">{removeAction.error}</p>
      )}
      <ConfirmDialog
        open={confirmRevokeId !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmRevokeId(null);
        }}
        title="Revoke this API key?"
        description="The key stops authenticating immediately. Clients using it will receive a 401 until a new key is issued. This cannot be undone."
        confirmLabel="Revoke key"
        destructive
        busy={revokeAction.busy}
        onConfirm={handleConfirmRevoke}
      />
      {revokeAction.error && confirmRevokeId !== null && (
        <p className="text-[11px] text-destructive">{revokeAction.error}</p>
      )}

      {/* ── Capabilities (honest classification) ── */}
      {guide && guide.capabilities.length > 0 && (
        <SectionCard icon={Play} title="Capabilities">
          <div className="space-y-1">
            {guide.capabilities.map((capability) => (
              <div key={capability.id} className="flex items-center gap-2 text-xs">
                <span
                  className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                    capability.status === "REAL"
                      ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                      : "bg-muted text-muted-foreground"
                  }`}
                >
                  {capability.status}
                </span>
                <span className="font-medium">{capability.label}</span>
                <span className="text-muted-foreground/70">{capability.note}</span>
              </div>
            ))}
          </div>
          <a
            href={`/agent/${agentId}/test`}
            className="mt-3 inline-flex items-center gap-1.5 text-[11px] text-primary hover:underline"
          >
            <ExternalLink className="h-3 w-3" /> Test this deployment in the Test Lab
          </a>
        </SectionCard>
      )}
    </div>
  );
}
