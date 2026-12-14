/**
 * LLM configuration resolution — pure and runtime-agnostic.
 *
 * This module deliberately has NO Node dependencies: it is imported both by
 * `use node` actions (the provider call itself — see `convex/llm.ts`) and by
 * ordinary queries/mutations (Settings, preflight, deployment views). Keeping
 * the DECISION logic here means "is Live Mode usable, and whose credential is
 * it?" is answered identically everywhere, and a query can never pull the Node
 * provider stack into the default Convex runtime.
 *
 * It lives under `convex/` on purpose: it reads operator secret env names
 * (`LLM_API_KEY`), and the source-tree credential guard in `secrets.test.ts`
 * requires server-only secret names to appear in Convex code only.
 *
 * ── Credential isolation (security-critical) ─────────────────────────────────
 *
 * There are two kinds of LLM credential and they are NOT interchangeable:
 *
 *   • USER-owned   — the key the user pasted in Settings; it is encrypted in the
 *                    vault and only ever used for that owner's own runs.
 *   • PLATFORM-owned — the deployment-wide `LLM_API_KEY` operator secret.
 *
 * A platform credential may ONLY be spent against an endpoint the operator
 * themselves controls: the real OpenAI endpoint, or a base URL that the
 * OPERATOR set through `LLM_API_URL`. It must never be paired with a base URL a
 * user typed — otherwise a user could point the runtime at their own server and
 * harvest the platform key from the `Authorization` header.
 */

import { operatorAllowsDemoPlatformKey, platformCredentialAllowedForOwner } from "../lib/agent/demoWorkspace";
import { apiKeyFormatError, normalizeApiKey } from "../lib/agent/normalizeApiKey";

export interface LLMConfig {
  provider: "openai" | "openai-compatible";
  baseUrl: string;
  apiKey: string;
  model: string;
  mode: "demo" | "live";
  /** Request timeout in milliseconds (default 60s, LLM_TIMEOUT_MS env override) */
  timeoutMs: number;
  /** Where the credential came from (auditability; never the value). */
  credentialSource: "user" | "platform" | "none";
  /**
   * True when a platform credential existed but was WITHHELD because it would
   * have been sent to a user-controlled endpoint, or because the owner runs a
   * demo workspace. The configuration reports this explicitly instead of
   * silently degrading into Demo Mode.
   */
  platformCredentialBlocked: boolean;
  /** WHY a platform credential was withheld (auditability; never the value). */
  platformCredentialBlockReason?: "custom-endpoint" | "demo-workspace";
}

/** Thrown with an explicit code the UI maps to a friendly message. */
export class LLMError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(`${code}:${message}`);
    this.code = code;
    this.name = "LLMError";
  }
}

export const DEFAULT_BASE_URL = "https://api.openai.com/v1";
export const DEFAULT_MODEL = "gpt-4o";
export const DEFAULT_TIMEOUT_MS = 60_000;

/**
 * Endpoints a PLATFORM credential may be spent on without further operator
 * configuration. Matched on the registrable host, not on a substring.
 */
export const TRUSTED_PLATFORM_ENDPOINTS = ["api.openai.com", "platform.openai.com"];

/** Hostnames that can never host a legitimate provider endpoint. */
const LOCAL_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa"];
const LOCAL_HOSTNAMES = ["localhost", "metadata.google.internal", "instance-data"];

export interface SettingsLike {
  llmProvider?: string;
  llmBaseUrl?: string;
  llmModel?: string;
  /**
   * Plaintext key IN MEMORY ONLY: a value the caller just decrypted from the
   * vault, or a test fixture. No database row carries this field any more.
   */
  llmApiKey?: string;
  llmMode?: "demo" | "live";
}

export interface CredentialStatus {
  /** A credential exists (vault, environment, or an explicit in-memory value). */
  hasCredential: boolean;
  configuredMode: "demo" | "live";
  /** Live Mode is selected AND usable. */
  live: boolean;
}

/** True when the host is exactly the endpoint or a subdomain of it. */
export function isTrustedPlatformEndpoint(baseUrl: string): boolean {
  let host: string;
  try {
    host = new URL(baseUrl).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return false;
  }
  return TRUSTED_PLATFORM_ENDPOINTS.some(
    (endpoint) => host === endpoint || host.endsWith(`.${endpoint}`),
  );
}

/**
 * Cheap, DNS-free sanity check applied to EVERY configured base URL before a
 * request is built: scheme, embedded credentials and obviously-local host
 * names. The address-level (DNS + private-range) check runs inside the Node
 * action, where real resolution is available — see `convex/llm.ts`.
 */
export function checkLlmBaseUrl(baseUrl: string): { ok: true } | { ok: false; code: string; detail: string } {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return { ok: false, code: "LLM_BASE_URL_INVALID", detail: `"${baseUrl.slice(0, 120)}" is not a valid URL.` };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return {
      ok: false,
      code: "LLM_BASE_URL_INVALID",
      detail: `Scheme "${url.protocol}" is not allowed: only http and https may be used.`,
    };
  }
  if (url.username || url.password) {
    return {
      ok: false,
      code: "LLM_BASE_URL_INVALID",
      detail: "Base URLs with embedded credentials (user:password@host) are refused.",
    };
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (LOCAL_HOSTNAMES.includes(host) || LOCAL_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    return {
      ok: false,
      code: "LLM_BASE_URL_BLOCKED",
      detail: `"${host}" is a local address, which is never a legitimate LLM provider endpoint.`,
    };
  }
  return { ok: true };
}

/**
 * Mode + credential presence WITHOUT decrypting anything.
 *
 * Queries and reporting code cannot read the vault (the default Convex runtime
 * has no crypto), but they still must answer "is Live Mode usable?" correctly.
 * `vaultHasKey` is the presence of the owner's encrypted `llm.apiKey` row:
 * exactly as informative as the old stored key, and never the value itself.
 */
export function credentialStatus(
  settings?: SettingsLike | null,
  vaultHasKey = false,
): CredentialStatus {
  const envKey = !!process.env.LLM_API_KEY;
  const hasCredential = vaultHasKey || !!settings?.llmApiKey || envKey;
  const configuredMode: "demo" | "live" =
    settings?.llmMode === "live" || (settings?.llmMode === undefined && hasCredential)
      ? "live"
      : "demo";
  return { hasCredential, configuredMode, live: configuredMode === "live" && hasCredential };
}

/** Effective provider of a configuration (settings win over the environment). */
function resolveProvider(settings?: SettingsLike | null): LLMConfig["provider"] {
  return settings?.llmProvider === "openai-compatible" ||
    (settings?.llmProvider === undefined && process.env.LLM_PROVIDER === "openai-compatible")
    ? "openai-compatible"
    : "openai";
}

/**
 * Resolve the effective LLM configuration for a user.
 * `settings` comes from the Convex settings table (server side) and never
 * contains a stored credential.
 */
/**
 * Owner-level (not settings-level) policy for credential resolution. Resolved
 * server-side from the owner's demo workspace row — never from a client field.
 */
export interface OwnerPolicy {
  /** The owner activated an authenticated demo workspace. */
  demoAccount?: boolean;
}

/**
 * Resolve the effective LLM configuration for a user.
 * `settings` comes from the Convex settings table (server side) and never
 * contains a stored credential. `policy` carries owner-level facts that are not
 * settings (demo workspace), resolved server-side by the caller.
 */
export function resolveConfig(
  settings?: SettingsLike | null,
  policy: OwnerPolicy = {},
): LLMConfig {
  const env = process.env;
  const userBaseUrl = (settings?.llmBaseUrl ?? "").trim();
  const envBaseUrl = (env.LLM_API_URL ?? "").trim();
  const baseUrl = userBaseUrl || envBaseUrl || DEFAULT_BASE_URL;

  // Credentials are normalized where they are READ as well as where they are
  // written: a key pasted (or stored) with a line break, a tab or an invisible
  // formatting character must still become a valid header value. Only
  // formatting is removed — see lib/agent/normalizeApiKey.
  const userKey = normalizeApiKey(settings?.llmApiKey ?? "");
  const envKey = normalizeApiKey(env.LLM_API_KEY ?? "");

  let apiKey = userKey;
  let credentialSource: LLMConfig["credentialSource"] = userKey ? "user" : "none";
  let platformCredentialBlocked = false;
  let platformCredentialBlockReason: LLMConfig["platformCredentialBlockReason"];

  if (!apiKey && envKey) {
    // A demo workspace never spends the deployment's platform credential: the
    // demo is an isolated try-out, not a free production account. (An operator
    // can opt in deliberately — see lib/agent/demoWorkspace.)
    const demoWithheld = !platformCredentialAllowedForOwner({
      isDemoAccount: policy.demoAccount === true,
      operatorAllowsDemoPlatformKey: operatorAllowsDemoPlatformKey(),
    });

    // The operator's OWN endpoint (both came from the environment) is always
    // fine; the real OpenAI endpoint is fine by definition. Anything else is a
    // user-supplied destination and may never receive the platform credential.
    const operatorOwnedEndpoint = userBaseUrl === "" && envBaseUrl !== "";
    if (demoWithheld) {
      platformCredentialBlocked = true;
      platformCredentialBlockReason = "demo-workspace";
    } else if (operatorOwnedEndpoint || isTrustedPlatformEndpoint(baseUrl)) {
      apiKey = envKey;
      credentialSource = "platform";
    } else {
      platformCredentialBlocked = true;
      platformCredentialBlockReason = "custom-endpoint";
    }
  }

  const mode: "demo" | "live" =
    settings?.llmMode === "live" || (settings?.llmMode === undefined && !!envKey)
      ? "live"
      : "demo";

  return {
    provider: resolveProvider(settings),
    baseUrl,
    apiKey,
    model: settings?.llmModel || env.LLM_MODEL || DEFAULT_MODEL,
    mode,
    timeoutMs:
      Number(env.LLM_TIMEOUT_MS) > 0 ? Number(env.LLM_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS,
    credentialSource,
    platformCredentialBlocked,
    platformCredentialBlockReason,
  };
}

/** True when a real LLM call can be attempted. */
export function isLive(config: LLMConfig): boolean {
  return config.mode === "live" && !!config.apiKey;
}

/**
 * Live Mode selected but not usable must FAIL EXPLICITLY — never degrade into a
 * silent Demo Mode run that would present mocked output as real.
 */
export function assertLiveReady(config: LLMConfig): void {
  if (config.mode !== "live") return;
  if (config.apiKey) {
    // A live request is only ever built for a URL that passed the cheap checks.
    const check = checkLlmBaseUrl(config.baseUrl);
    if (!check.ok) throw new LLMError(check.code, check.detail);
    // A credential that cannot be sent as a header value fails EXPLICITLY here
    // (instead of surfacing as a raw HTTP client error later). The message never
    // contains the credential or the offending character.
    const format = apiKeyFormatError(config.apiKey);
    if (format) throw new LLMError(format.code, format.message);
    return;
  }
  if (config.platformCredentialBlocked) {
    throw new LLMError(
      "LLM_CREDENTIAL_BLOCKED",
      config.platformCredentialBlockReason === "demo-workspace"
        ? "This demo workspace does not use the deployment's platform API key. Add your own key in Settings → AI Configuration to run in Live Mode."
        : "The deployment's platform API key is not used with a custom provider endpoint (that would leak it). Add your own API key in Settings → AI Configuration.",
    );
  }
  throw new LLMError(
    "LLM_NOT_CONFIGURED",
    "Live Mode is selected but no API key is configured. Add your key in Settings → AI Configuration.",
  );
}

/** Short, safe model identifier for logs/UI (never includes the key). */
export function describeModel(config: LLMConfig): string {
  return `${config.provider}/${config.model}${isLive(config) ? " (live)" : " (demo)"}`;
}
