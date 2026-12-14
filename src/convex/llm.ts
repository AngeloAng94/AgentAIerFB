"use node";

/**
 * LLM provider layer (server-side only — API keys never reach the client).
 *
 * This module is the ONLY place a provider request is built. It re-exports the
 * pure configuration logic from `./llmConfig` (so callers can keep
 * importing from here) and adds the parts that need a real socket:
 *
 *   • the address-level SSRF guard on the configured base URL — the same
 *     hardened `urlSafety` guard the HTTP tool uses, not a second implementation;
 *   • native function-calling declarations plus the OpenAI tool-call exchange;
 *   • explicit, classified errors that never echo a provider response body.
 *
 * Codes: LLM_NOT_CONFIGURED, LLM_CREDENTIAL_BLOCKED, LLM_AUTH, LLM_RATE_LIMIT,
 * LLM_TIMEOUT, LLM_NETWORK, LLM_SERVER_ERROR, LLM_BAD_RESPONSE, LLM_BASE_URL_*,
 * LLM_KEY_INVALID_FORMAT (the credential cannot be sent as a header value),
 * LLM_REDIRECT_BLOCKED (the endpoint answered with a redirect — never followed).
 */

import { v } from "convex/values";
import { internalAction } from "./_generated/server";
import { internal } from "./_generated/api";
import type { ChatMessage, ChatToolCall, LLMResponse, LLMToolDefinition } from "./llmtypes";
import {
  DEFAULT_TIMEOUT_MS,
  LLMError,
  assertLiveReady,
  checkLlmBaseUrl,
  resolveConfig,
  type LLMConfig,
  type SettingsLike,
} from "./llmConfig";
import {
  DEFAULT_HTTP_POLICY,
  UrlGuardError,
  guardedHttpRequest,
  validateTarget,
  type GuardedResponse,
} from "../lib/agent/urlSafety";
import {
  API_KEY_FORMAT_MESSAGE,
  isHeaderValidationError,
  normalizeAndValidateApiKey,
} from "../lib/agent/normalizeApiKey";
import { applyStrictToolCalling } from "../lib/agent/toolSchema";
import { decryptSecret } from "./secretVault";

export {
  DEFAULT_BASE_URL,
  DEFAULT_MODEL,
  DEFAULT_TIMEOUT_MS,
  LLMError,
  TRUSTED_PLATFORM_ENDPOINTS,
  assertLiveReady,
  checkLlmBaseUrl,
  credentialStatus,
  describeModel,
  isLive,
  isTrustedPlatformEndpoint,
  resolveConfig,
} from "./llmConfig";
export type { CredentialStatus, LLMConfig, SettingsLike } from "./llmConfig";

/**
 * True when the deployment explicitly allows loopback/private LLM endpoints.
 *
 * Default is DENY: a private-address provider is only reachable when the
 * operator says so. `AGENT_LLM_ALLOW_PRIVATE` is the precise switch;
 * `AGENT_HTTP_ALLOW_PRIVATE` is honoured too because it is the same operator
 * decision ("this deployment may call its own private network") that already
 * governs the outbound HTTP tool.
 */
export function llmAllowPrivateAddresses(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const flag = (value: string | undefined) => /^(1|true|yes|on)$/i.test(String(value ?? ""));
  return flag(env.AGENT_LLM_ALLOW_PRIVATE) || flag(env.AGENT_HTTP_ALLOW_PRIVATE);
}

/**
 * Address-level guard for the configured base URL.
 *
 * Reuses the outbound HTTP guard (allowlist is not applied here — the base URL
 * is operator/user configuration, not model output — but DNS resolution,
 * private/loopback/link-local/metadata classification and address pinning all
 * apply). Loopback providers (a local model server) require the deployment to
 * opt in with `AGENT_LLM_ALLOW_PRIVATE=1`, exactly like the HTTP tool.
 */
export async function assertBaseUrlAddressAllowed(baseUrl: string): Promise<void> {
  const check = checkLlmBaseUrl(baseUrl);
  if (!check.ok) throw new LLMError(check.code, check.detail);
  try {
    await validateTarget(baseUrl, {
      ...DEFAULT_HTTP_POLICY,
      allowPrivateAddresses: llmAllowPrivateAddresses(),
      maxRedirects: 0,
    });
  } catch (err) {
    if (err instanceof UrlGuardError) {
      throw new LLMError(
        err.code.startsWith("SSRF") ? "LLM_BASE_URL_BLOCKED" : "LLM_BASE_URL_INVALID",
        `The configured provider endpoint was refused: ${err.detail}`,
      );
    }
    throw err;
  }
}

/**
 * Declare the agent's compiled tools through the native function-calling API.
 *
 * The tool's OWN registry `inputSchema` travels with the declaration, including
 * its `required` list: that is what tells a real model that, for example, a
 * `web_search` call without a non-empty `query` is not a valid call at all.
 * A tool that genuinely declares no schema keeps an explicitly permissive one
 * (it is never given a fabricated `required`).
 */
export function toolDefinitionsFor(
  tools: Array<{ toolId: string; name: string; description: string; inputSchema: Record<string, unknown> }>,
): LLMToolDefinition[] {
  return tools.map((tool) => {
    const hasSchema = !!tool.inputSchema && Object.keys(tool.inputSchema).length > 0;
    return {
      type: "function" as const,
      function: {
        name: tool.toolId,
        description: tool.description || tool.name,
        parameters: hasSchema
          ? tool.inputSchema
          : { type: "object", properties: {}, additionalProperties: true },
      },
    };
  });
}

/**
 * Map a refusal from the outbound guard onto an explicit, credential-free code.
 * Nothing here echoes the destination's response body or the API key.
 */
function guardErrorToLlmError(err: unknown, config: LLMConfig): LLMError {
  // A credential that cannot be placed in an HTTP header (a formatting artifact
  // that survived normalization, or any other invalid header character) is a
  // KEY problem, not a network problem: the raw client exception is mapped to an
  // explicit, value-free code instead of being echoed to the user.
  if (isHeaderValidationError(err)) {
    return new LLMError("LLM_KEY_INVALID_FORMAT", API_KEY_FORMAT_MESSAGE);
  }
  if (err instanceof UrlGuardError) {
    if (err.code === "URL_TIMEOUT") {
      return new LLMError(
        "LLM_TIMEOUT",
        `The provider did not respond within ${Math.round(
          (config.timeoutMs || DEFAULT_TIMEOUT_MS) / 1000,
        )}s.`,
      );
    }
    if (err.code === "URL_TOO_MANY_REDIRECTS" || err.code === "URL_REDIRECT_BLOCKED") {
      // A provider endpoint must answer directly. Following a redirect would
      // hand the Authorization header to a second, unverified destination.
      return new LLMError(
        "LLM_REDIRECT_BLOCKED",
        "The provider endpoint answered with a redirect. Provider requests never follow redirects, so the request was refused before any credential could reach another destination.",
      );
    }
    if (err.code.startsWith("SSRF")) {
      return new LLMError(
        "LLM_BASE_URL_BLOCKED",
        `The provider endpoint address was refused: ${err.detail}`,
      );
    }
    return new LLMError("LLM_BASE_URL_INVALID", `The provider endpoint was refused: ${err.detail}`);
  }
  return new LLMError(
    "LLM_NETWORK",
    err instanceof Error ? err.message : "Network error reaching the LLM provider.",
  );
}

/**
 * The provider transport. Production callers never pass one: the hardened,
 * guarded primitive (pinned DNS, address classification, zero redirects) is
 * what actually performs the request. The parameter exists so the provider
 * failure mapping can be tested without a network, in the same way the outbound
 * HTTP guard takes an injectable DNS resolver.
 */
export type ProviderTransport = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; timeoutMs?: number },
) => Promise<GuardedResponse>;

/**
 * Send a chat completion request to the configured provider.
 *
 * The request goes through the SAME hardened outbound primitive the HTTP tool
 * uses (`urlSafety.guardedHttpRequest`): the address is pinned to the validated
 * DNS answer and REDIRECTS ARE NEVER FOLLOWED (`maxRedirects: 0`). Validating
 * only the first hop is not enough — a public endpoint could answer 307 with a
 * `Location: http://127.0.0.1:...` and the Authorization header would be spent
 * against an internal service. Every hop is refused before it is requested.
 *
 * Throws LLMError with explicit codes; Demo Mode callers handle the fallback.
 */
export async function chatCompletion(
  config: LLMConfig,
  messages: ChatMessage[],
  options?: {
    temperature?: number;
    maxTokens?: number;
    model?: string;
    tools?: LLMToolDefinition[];
  },
  /** Test seam only (see ProviderTransport). Production passes nothing. */
  transport?: ProviderTransport,
): Promise<LLMResponse> {
  if (!config.apiKey) {
    // Reuse the single explanation of WHY there is no usable credential.
    assertLiveReady({ ...config, mode: "live" });
    throw new LLMError(
      "LLM_NOT_CONFIGURED",
      "No API key configured. Set it in Settings → AI Configuration.",
    );
  }

  // Final defensive validation before the header is constructed: the transport
  // is only ever handed a credential that is safe as an HTTP header value, even
  // if the caller built the config itself.
  const credential = normalizeAndValidateApiKey(config.apiKey);
  if (!credential.ok) {
    throw new LLMError(credential.code as string, credential.message as string);
  }

  await assertBaseUrlAddressAllowed(config.baseUrl);

  const url = `${config.baseUrl.replace(/\/$/, "")}/chat/completions`;
  const body: Record<string, unknown> = {
    model: options?.model || config.model,
    messages,
    temperature: options?.temperature ?? 0.3,
    max_tokens: options?.maxTokens ?? 4096,
  };
  if (options?.tools && options.tools.length > 0) {
    // The declared tools are the model's contract. For the real OpenAI endpoint
    // that contract is additionally ENFORCED by strict structured tool calling
    // where the schema allows it; every other (OpenAI-compatible) endpoint gets
    // the definitions untouched — see lib/agent/toolSchema.ts.
    body.tools = options.tools.map((tool) => applyStrictToolCalling(tool, config.provider));
    body.tool_choice = "auto";
  }

  const send: ProviderTransport =
    transport ??
    (async (target, init) =>
      await guardedHttpRequest(target, init, {
        ...DEFAULT_HTTP_POLICY,
        // A provider host is operator/user configuration, not model output, so
        // the HTTP tool's allowlist does not apply — the address classification,
        // pinning and redirect refusal do, exactly as they do for the tool path.
        allowPrivateAddresses: llmAllowPrivateAddresses(),
        // POST is the provider protocol; the endpoint/credential decision was
        // already made above (trusted platform endpoint or the owner's own key).
        allowWriteMethods: true,
        // Never follow a redirect with a credential attached.
        maxRedirects: 0,
      }));

  let response: GuardedResponse;
  try {
    response = await send(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${credential.key}`,
      },
      body: JSON.stringify(body),
      timeoutMs: config.timeoutMs || DEFAULT_TIMEOUT_MS,
    });
  } catch (err) {
    throw guardErrorToLlmError(err, config);
  }

  const status = response.status;
  if (!response.ok) {
    // The provider body can carry request echoes or other sensitive material:
    // it was read by the guard (to drain the socket) and is discarded here.
    if (status === 401 || status === 403) {
      throw new LLMError("LLM_AUTH", "Your API key is invalid or missing permissions.");
    }
    if (status === 429) {
      throw new LLMError("LLM_RATE_LIMIT", "Rate limit reached on the LLM provider.");
    }
    if (status === 400 || status === 422) {
      throw new LLMError(
        "LLM_BAD_REQUEST",
        `The provider rejected the request (${status}). The conversation sent to the model was structurally invalid.`,
      );
    }
    throw new LLMError("LLM_SERVER_ERROR", `The provider returned status ${status}.`);
  }

  const data = (() => {
    try {
      return JSON.parse(response.text) as {
        choices?: {
          message?: {
            content?: string | null;
            tool_calls?: Array<{
              id?: string;
              type?: string;
              function?: { name?: string; arguments?: string };
            }>;
          };
        }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
      };
    } catch {
      return null;
    }
  })();

  const message = data?.choices?.[0]?.message;
  const toolCalls: ChatToolCall[] = (message?.tool_calls ?? [])
    .filter((call) => typeof call?.function?.name === "string" && call.function.name !== "")
    .map((call, index) => ({
      id: String(call.id && call.id !== "" ? call.id : `call_native_${index}`),
      type: "function" as const,
      function: {
        name: String(call.function?.name),
        arguments: String(call.function?.arguments ?? "{}"),
      },
    }));

  const content = typeof message?.content === "string" ? message.content : "";
  if (content === "" && toolCalls.length === 0) {
    throw new LLMError("LLM_BAD_RESPONSE", "Provider returned an empty completion.");
  }

  return {
    content,
    toolCalls,
    tokenUsage: {
      prompt: data?.usage?.prompt_tokens ?? 0,
      completion: data?.usage?.completion_tokens ?? 0,
      total: data?.usage?.total_tokens ?? 0,
    },
  };
}

/**
 * Test the connection with a tiny completion. Returns an explicit result the
 * Settings UI can render directly. Never logs or returns the API key.
 */
export async function testConnection(
  config: LLMConfig,
  /** Test seam only (see ProviderTransport). Production passes nothing. */
  transport?: ProviderTransport,
): Promise<{
  ok: boolean;
  code?: string;
  message: string;
  model: string;
  latencyMs: number;
}> {
  const started = Date.now();
  try {
    await chatCompletion(
      config,
      [{ role: "user", content: "Reply with the single word: ok" }],
      {
        maxTokens: 8,
        temperature: 0,
      },
      transport,
    );
    return { ok: true, message: "Connected", model: config.model, latencyMs: Date.now() - started };
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    const match = raw.match(/^([A-Z_]+):(.*)$/s);
    return {
      ok: false,
      code: match?.[1] || "LLM_UNKNOWN",
      message: match?.[2] || raw,
      model: config.model,
      latencyMs: Date.now() - started,
    };
  }
}

/**
 * Owner-scoped connection test — the provider call itself.
 *
 * Lives in this `use node` module because it needs the SSRF guard (DNS) and
 * `fetch`, neither of which the default Convex runtime offers. The caller
 * (Settings) supplies only the form overrides; identity, the settings row and
 * the encrypted credential are resolved HERE from the owner id it passes, so a
 * client can never test a connection with somebody else's key.
 */
export const testConnectionForOwner = internalAction({
  args: {
    userId: v.string(),
    llmProvider: v.optional(v.union(v.literal("openai"), v.literal("openai-compatible"))),
    llmBaseUrl: v.optional(v.string()),
    llmModel: v.optional(v.string()),
    llmApiKey: v.optional(v.string()),
    llmMode: v.union(v.literal("demo"), v.literal("live")),
  },
  handler: async (ctx, args) => {
    const row = (await ctx.runQuery(internal.settings.readForOwner, {
      userId: args.userId,
    })) as Record<string, unknown> | null;

    let stored: string | undefined;
    let vaultError: { code: string; message: string } | undefined;
    if (!args.llmApiKey?.trim()) {
      try {
        const vault = (await ctx.runQuery(internal.secretStore.readForOwner, {
          userId: args.userId,
          name: "llm.apiKey",
        })) as { name: string; valueCipher: string } | null;
        if (vault) stored = await decryptSecret(vault.valueCipher);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        vaultError = {
          code: (message.match(/^([A-Z_]+):/)?.[1] ?? "SECRET_UNDECRYPTABLE") as string,
          message: message.replace(/^[A-Z_]+:/, ""),
        };
      }
    }

    if (vaultError) {
      return {
        ok: false,
        code: vaultError.code,
        message: vaultError.message,
        model: args.llmModel || "",
        latencyMs: 0,
      };
    }

    // Owner policy travels with the resolution here too: a demo workspace never
    // spends the deployment's platform credential, not even for a connection
    // test the owner explicitly asked for.
    const demoAccount = (await ctx.runQuery(internal.demoWorkspace.isDemoOwner, {
      userId: args.userId,
    })) as boolean;

    const config = resolveConfig(
      {
        ...(row || {}),
        llmProvider: args.llmProvider ?? (row?.llmProvider as string | undefined),
        llmBaseUrl: args.llmBaseUrl || (row?.llmBaseUrl as string | undefined),
        llmModel: args.llmModel || (row?.llmModel as string | undefined),
        llmApiKey: args.llmApiKey?.trim() || stored,
        llmMode: args.llmMode,
      } as SettingsLike,
      { demoAccount },
    );

    return await testConnection(config);
  },
});

// ── JSON helper ──────────────────────────────────────────────────────────────
export function parseJSONResponse<T>(text: string): T {
  let cleaned = text.trim();
  if (cleaned.startsWith("```json")) cleaned = cleaned.slice(7);
  else if (cleaned.startsWith("```")) cleaned = cleaned.slice(3);
  if (cleaned.endsWith("```")) cleaned = cleaned.slice(0, -3);
  return JSON.parse(cleaned.trim()) as T;
}

export type { ChatMessage, ChatToolCall, LLMResponse, LLMToolDefinition };
