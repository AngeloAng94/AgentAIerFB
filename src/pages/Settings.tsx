import { useState } from "react";
import { useAction, useMutation, useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { useNavigate } from "react-router";
import { motion } from "framer-motion";
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Eye,
  KeyRound,
  Loader2,
  PlugZap,
  Server,
  Settings2,
  ShieldCheck,
  Sparkles,
  Webhook,
  XCircle,
} from "lucide-react";
import { AppSidebar } from "@/components/AppSidebar";
import { useLanguage } from "@/lib/i18n";
import { normalizeAndValidateApiKey } from "@/lib/agent/normalizeApiKey";

type Provider = "openai" | "openai-compatible";
type Mode = "demo" | "live";

interface TestOutcome {
  ok: boolean;
  code?: string;
  message: string;
  model?: string;
  latencyMs?: number;
  /** Human-readable description of the effective provider/model/mode. */
  effective: string;
}

export default function Settings() {
  const navigate = useNavigate();
  const { t } = useLanguage();

  const settings = useQuery(api.settings.get);
  // The credential is encrypted at rest server-side: saving it stores ciphertext
  // only, so the plaintext key never leaves the server or the request.
  const saveSettings = useMutation(api.settings.save);
  const testConnection = useAction(api.settings.testConnectionAction);
  // Approval notifications: the webhook target is a secret too (it can embed a
  // token), so it is written encrypted and only revealed on demand.
  const getNotificationTarget = useAction(api.settings.getNotificationTarget);
  const setNotificationTarget = useAction(api.settings.setNotificationTarget);
  const [webhook, setWebhook] = useState("");
  const [isSavingHook, setIsSavingHook] = useState(false);
  const [hookSavedAt, setHookSavedAt] = useState<number | null>(null);
  const [hookError, setHookError] = useState<string | null>(null);

  // The form shows what the user typed, falling back to the stored (key-free)
  // configuration — no state syncing in an effect.
  const [overrides, setOverrides] = useState<{
    provider?: Provider;
    baseUrl?: string;
    model?: string;
    mode?: Mode;
  }>({});
  const [apiKey, setApiKey] = useState("");

  const provider: Provider = overrides.provider ?? ((settings?.llmProvider as Provider) || "openai");
  const baseUrl = overrides.baseUrl ?? settings?.llmBaseUrl ?? "";
  const model = overrides.model ?? settings?.llmModel ?? "";
  const mode: Mode = overrides.mode ?? ((settings?.llmMode as Mode) || "demo");

  const [isSaving, setIsSaving] = useState(false);
  const [isTesting, setIsTesting] = useState(false);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<TestOutcome | null>(null);

  /**
   * Strip copy/paste formatting from the typed key BEFORE it leaves the browser.
   * `null` means "nothing typed" (keep the stored key). A value that still cannot
   * be sent as an HTTP header is reported locally, so the provider layer never
   * has to deal with it.
   */
  const readKeyInput = () =>
    apiKey.trim() === "" ? null : normalizeAndValidateApiKey(apiKey);

  /** Turn a coded server error into a clean, actionable message (never a code). */
  const friendlyError = (err: unknown): string => {
    const raw = err instanceof Error ? err.message : String(err ?? "");
    const match = raw.match(/^([A-Z][A-Z_]{3,}):([\s\S]*)$/);
    if (!match) return raw || t.settings.errorSave;
    const [, code, detail] = match;
    if (code === "SECRET_KEY_NOT_CONFIGURED") return t.settings.vaultMissing;
    return detail.trim() || raw;
  };

  const handleSave = async () => {
    setIsSaving(true);
    setError(null);
    setSavedAt(null);
    try {
      if (mode === "live" && !apiKey.trim() && !settings?.hasApiKey) {
        throw new Error(t.settings.errorLiveNoKey);
      }
      const key = readKeyInput();
      if (key && !key.ok) throw new Error(key.message);
      await saveSettings({
        llmProvider: provider,
        llmBaseUrl: baseUrl.trim() || undefined,
        llmModel: model.trim() || undefined,
        llmApiKey: key?.ok ? key.key : undefined,
        llmMode: mode,
      });
      setApiKey("");
      setSavedAt(Date.now());
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setIsSaving(false);
    }
  };

  const handleTest = async () => {
    setIsTesting(true);
    setError(null);
    setOutcome(null);
    try {
      const key = readKeyInput();
      if (key && !key.ok) {
        // No request is attempted with a credential that cannot be sent.
        setOutcome({
          ok: false,
          code: key.code,
          message: key.message as string,
          effective: `${provider} · ${model || "default"} · ${mode}`,
        });
        return;
      }
      const result = (await testConnection({
        llmProvider: provider,
        llmBaseUrl: baseUrl.trim() || undefined,
        llmModel: model.trim() || undefined,
        llmApiKey: key?.ok ? key.key : undefined,
        llmMode: mode,
      })) as TestOutcome;
      setOutcome(result);
    } catch (err) {
      setOutcome({
        ok: false,
        message: friendlyError(err),
        effective: `${provider} · ${model || "default"} · ${mode}`,
      });
    } finally {
      setIsTesting(false);
    }
  };

  /** Write the given URL (empty = remove). The caller passes the value, so a
   *  "remove" click can never re-submit the stale controlled input. */
  const saveWebhook = async (raw: string) => {
    setIsSavingHook(true);
    setHookError(null);
    setHookSavedAt(null);
    try {
      await setNotificationTarget({ webhookUrl: raw.trim() || null });
      setWebhook("");
      setHookSavedAt(Date.now());
    } catch (err) {
      setHookError(err instanceof Error ? err.message : t.settings.approvalError);
    } finally {
      setIsSavingHook(false);
    }
  };

  const handleSaveWebhook = () => void saveWebhook(webhook);
  const handleClearWebhook = () => void saveWebhook("");

  const handleRevealWebhook = async () => {
    setHookError(null);
    try {
      const target = (await getNotificationTarget({})) as { webhookUrl: string | null };
      setWebhook(target.webhookUrl ?? "");
    } catch (err) {
      setHookError(err instanceof Error ? err.message : t.settings.approvalError);
    }
  };

  const inputClass =
    "w-full rounded-xl border border-border bg-background px-4 py-2.5 text-sm placeholder:text-muted-foreground/50 focus:border-primary/50 focus:outline-none focus:ring-2 focus:ring-primary/20";

  return (
    <div className="min-h-screen bg-background">
      <AppSidebar />
      <main className="ml-64 min-h-screen">
        <div className="mx-auto max-w-3xl px-8 py-10">
          <motion.button
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            onClick={() => navigate("/dashboard")}
            className="mb-6 flex items-center gap-2 text-sm text-muted-foreground transition-colors hover:text-foreground"
          >
            <ArrowLeft className="h-4 w-4" />
            {t.settings.back}
          </motion.button>

          <motion.div initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }}>
            <div className="mb-3 inline-flex items-center gap-2 rounded-full bg-primary/10 px-3 py-1 text-xs font-medium text-primary">
              <Settings2 className="h-3.5 w-3.5" />
              {t.settings.title}
            </div>
            <h1 className="text-2xl font-bold tracking-tight">{t.settings.title}</h1>
            <p className="mt-1 text-sm text-muted-foreground">{t.settings.subtitle}</p>
          </motion.div>

          {settings === undefined || settings === null ? (
            <div className="mt-10 flex items-center gap-3 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              {t.settings.testing}
            </div>
          ) : (
            <>
              {/* Run mode */}
              <motion.div
                initial={{ opacity: 0, y: 12 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: 0.05 }}
                className="mt-8"
              >
                <p className="mb-3 text-sm font-medium">{t.settings.mode}</p>
                <div className="grid gap-3 sm:grid-cols-2">
                  {(
                    [
                      { value: "demo" as Mode, title: t.settings.modeDemo, desc: t.settings.modeDemoDesc },
                      { value: "live" as Mode, title: t.settings.modeLive, desc: t.settings.modeLiveDesc },
                    ] as const
                  ).map((option) => (
                    <button
                      key={option.value}
                      onClick={() => setOverrides((prev) => ({ ...prev, mode: option.value }))}
                      className={`rounded-2xl border p-4 text-left transition-all ${
                        mode === option.value
                          ? "border-primary/60 bg-primary/[0.06]"
                          : "border-border/60 bg-card hover:border-border"
                      }`}
                    >
                      <div className="flex items-center gap-2">
                        {option.value === "live" ? (
                          <Eye className="h-4 w-4 text-primary" />
                        ) : (
                          <Sparkles className="h-4 w-4 text-primary" />
                        )}
                        <span className="text-sm font-semibold">{option.title}</span>
                        {mode === option.value && (
                          <CheckCircle2 className="ml-auto h-4 w-4 text-primary" />
                        )}
                      </div>
                      <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
                        {option.desc}
                      </p>
                    </button>
                  ))}
                </div>
              </motion.div>

              {/* Provider configuration */}
              <motion.div
                initial={{ opacity: 0, y: 12 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: 0.1 }}
                className="mt-6 space-y-5 rounded-2xl border border-border/60 bg-card p-6"
              >
                <div>
                  <label className="mb-2 block text-sm font-medium">{t.settings.provider}</label>
                  <div className="flex gap-2">
                    {(
                      [
                        { value: "openai" as Provider, label: t.settings.providerOpenai },
                        { value: "openai-compatible" as Provider, label: t.settings.providerCompatible },
                      ] as const
                    ).map((option) => (
                      <button
                        key={option.value}
                        onClick={() => setOverrides((prev) => ({ ...prev, provider: option.value }))}
                        className={`rounded-xl border px-3.5 py-2 text-xs font-medium transition-colors ${
                          provider === option.value
                            ? "border-primary/60 bg-primary/10 text-primary"
                            : "border-border text-muted-foreground hover:text-foreground"
                        }`}
                      >
                        {option.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <label className="mb-2 flex items-center gap-2 text-sm font-medium">
                    <KeyRound className="h-3.5 w-3.5" />
                    {t.settings.apiKey}
                  </label>
                  <input
                    type="password"
                    value={apiKey}
                    onChange={(e) => setApiKey(e.target.value)}
                    placeholder={t.settings.apiKeyPlaceholder}
                    className={inputClass}
                    autoComplete="off"
                  />
                  <p className="mt-1.5 text-[11px] text-muted-foreground/70">
                    {settings.hasApiKey ? t.settings.apiKeyStored : t.settings.apiKeyMissing}
                  </p>
                  <p className="mt-1 text-[11px] text-muted-foreground/60">
                    {t.settings.keyFormatHelp}
                  </p>
                  {settings.secretStorageConfigured === false && (
                    <div className="mt-3 flex items-start gap-2 rounded-lg bg-destructive/10 p-3">
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-destructive" />
                      <p className="text-[11px] leading-relaxed text-destructive">
                        {t.settings.vaultMissing}
                      </p>
                    </div>
                  )}
                </div>

                <div>
                  <label className="mb-2 flex items-center gap-2 text-sm font-medium">
                    <Server className="h-3.5 w-3.5" />
                    {t.settings.baseUrl}
                  </label>
                  <input
                    type="text"
                    value={baseUrl}
                    onChange={(e) => setOverrides((prev) => ({ ...prev, baseUrl: e.target.value }))}
                    placeholder="https://api.openai.com/v1"
                    className={inputClass}
                  />
                  <p className="mt-1.5 text-[11px] text-muted-foreground/70">
                    {t.settings.baseUrlHint}
                  </p>
                </div>

                <div>
                  <label className="mb-2 block text-sm font-medium">{t.settings.model}</label>
                  <input
                    type="text"
                    value={model}
                    onChange={(e) => setOverrides((prev) => ({ ...prev, model: e.target.value }))}
                    placeholder="gpt-4o"
                    className={inputClass}
                  />
                  <p className="mt-1.5 text-[11px] text-muted-foreground/70">
                    {t.settings.modelHint}
                  </p>
                </div>

                {error && (
                  <div className="rounded-lg bg-destructive/10 p-3">
                    <p className="text-xs font-semibold text-destructive">{error}</p>
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-3 pt-1">
                  <button
                    onClick={handleSave}
                    disabled={isSaving}
                    className="inline-flex items-center gap-2 rounded-xl bg-primary px-4 py-2.5 text-sm font-semibold text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
                  >
                    {isSaving ? (
                      <>
                        <Loader2 className="h-4 w-4 animate-spin" />
                        {t.settings.saving}
                      </>
                    ) : (
                      t.settings.save
                    )}
                  </button>
                  <button
                    onClick={handleTest}
                    disabled={isTesting}
                    className="inline-flex items-center gap-2 rounded-xl border border-border px-4 py-2.5 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
                  >
                    {isTesting ? (
                      <>
                        <Loader2 className="h-4 w-4 animate-spin" />
                        {t.settings.testing}
                      </>
                    ) : (
                      <>
                        <PlugZap className="h-4 w-4" />
                        {t.settings.test}
                      </>
                    )}
                  </button>
                  {savedAt && (
                    <span className="text-xs text-emerald-600 dark:text-emerald-400">{t.settings.saved}</span>
                  )}
                </div>
              </motion.div>

              {/* Test result */}
              {outcome && (
                <motion.div
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  className={`mt-4 rounded-2xl border p-5 ${
                    outcome.ok
                      ? "border-emerald-500/30 bg-emerald-500/[0.05]"
                      : "border-destructive/30 bg-destructive/[0.04]"
                  }`}
                >
                  <div className="flex items-center gap-2">
                    {outcome.ok ? (
                      <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                    ) : (
                      <XCircle className="h-4 w-4 text-destructive" />
                    )}
                    <p
                      className={`text-sm font-semibold ${
                        outcome.ok ? "text-emerald-700 dark:text-emerald-400" : "text-destructive"
                      }`}
                    >
                      {outcome.ok ? t.settings.connected : t.settings.failed}
                    </p>
                    {outcome.ok && outcome.latencyMs !== undefined && (
                      <span className="text-xs text-muted-foreground">
                        {outcome.latencyMs}ms
                      </span>
                    )}
                  </div>
                  {!outcome.ok && (
                    <p className="mt-2 text-xs text-destructive/90">{outcome.message}</p>
                  )}
                  <p className="mt-2 text-xs text-muted-foreground">{outcome.effective}</p>
                </motion.div>
              )}

              {/* Approval notifications (human-in-the-loop channel) */}
              <motion.div
                initial={{ opacity: 0, y: 12 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: 0.15 }}
                className="mt-6 space-y-4 rounded-2xl border border-border/60 bg-card p-6"
              >
                <div className="flex items-start gap-3">
                  <Webhook className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
                  <div>
                    <h2 className="text-sm font-semibold">{t.settings.approvalTitle}</h2>
                    <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                      {t.settings.approvalSubtitle}
                    </p>
                  </div>
                  <span
                    className={`ml-auto shrink-0 rounded-full px-2.5 py-1 text-[11px] font-medium ${
                      settings.hasApprovalWebhook
                        ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                        : "bg-muted text-muted-foreground"
                    }`}
                  >
                    {settings.hasApprovalWebhook
                      ? t.settings.approvalStatusOn
                      : t.settings.approvalStatusOff}
                  </span>
                </div>

                <div>
                  <label className="mb-2 block text-sm font-medium">
                    {t.settings.approvalUrl}
                  </label>
                  <input
                    type="url"
                    value={webhook}
                    onChange={(e) => setWebhook(e.target.value)}
                    placeholder={t.settings.approvalUrlPlaceholder}
                    className={inputClass}
                    autoComplete="off"
                  />
                </div>

                {hookError && (
                  <div className="rounded-lg bg-destructive/10 p-3">
                    <p className="text-xs font-semibold text-destructive">{hookError}</p>
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-3">
                  <button
                    onClick={handleSaveWebhook}
                    disabled={isSavingHook}
                    className="inline-flex items-center gap-2 rounded-xl bg-primary px-4 py-2.5 text-sm font-semibold text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
                  >
                    {isSavingHook ? (
                      <>
                        <Loader2 className="h-4 w-4 animate-spin" />
                        {t.settings.approvalSaving}
                      </>
                    ) : (
                      t.settings.approvalSave
                    )}
                  </button>
                  <button
                    onClick={handleRevealWebhook}
                    className="inline-flex items-center gap-2 rounded-xl border border-border px-4 py-2.5 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground"
                  >
                    <Eye className="h-4 w-4" />
                    {t.settings.approvalShow}
                  </button>
                  {settings.hasApprovalWebhook && (
                    <button
                      onClick={handleClearWebhook}
                      disabled={isSavingHook}
                      className="inline-flex items-center gap-2 rounded-xl border border-border px-4 py-2.5 text-sm font-medium text-muted-foreground transition-colors hover:text-destructive disabled:opacity-50"
                    >
                      <XCircle className="h-4 w-4" />
                      {t.settings.approvalClear}
                    </button>
                  )}
                  {hookSavedAt && (
                    <span className="text-xs text-emerald-600 dark:text-emerald-400">{t.settings.approvalSaved}</span>
                  )}
                </div>

                <p className="flex items-start gap-2 text-xs leading-relaxed text-muted-foreground">
                  <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary/70" />
                  {t.settings.approvalNote}
                </p>
              </motion.div>

              {/* Last stored test + security note */}
              <div className="mt-6 space-y-3">
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <ShieldCheck className="h-3.5 w-3.5" />
                  {settings.lastConnectionTest
                    ? `${t.settings.lastTested(
                        new Date(settings.lastConnectionTest.at).toLocaleString(),
                      )} — ${
                        settings.lastConnectionTest.ok
                          ? t.settings.connected
                          : t.settings.failed
                      }`
                    : t.settings.neverTested}
                </div>
                <div className="rounded-2xl border border-border/60 bg-muted/30 p-4">
                  <p className="flex items-start gap-2 text-xs leading-relaxed text-muted-foreground">
                    <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary/70" />
                    {t.settings.securityNote}
                  </p>
                </div>
              </div>
            </>
          )}
        </div>
      </main>
    </div>
  );
}
