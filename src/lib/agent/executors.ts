// ── AgentAIer engine: Tool executors ─────────────────────────────────────────
// Executing tools is intentionally separate from tool definitions and from the
// runtime. Each executor implements the same contract; the runtime only knows
// that contract, never a specific tool.

import {
  DEFAULT_HTTP_POLICY,
  UrlGuardError,
  destinationExplicitlyAllowlisted,
  guardedHttpRequest,
  isIdempotentHttpMethod,
  type HttpPolicy,
} from "./urlSafety";

// The method classification lives with the URL guard (it decides whether a write
// is allowed at all); re-exported here because the executor policy uses it.
export { IDEMPOTENT_HTTP_METHODS, isIdempotentHttpMethod } from "./urlSafety";

export interface ToolExecutionResult {
  ok: boolean;
  output: unknown;
  error?: string;
  durationMs: number;
}

export interface ToolExecutionContext {
  mode: "demo" | "live";
  /** Fallback demo payload from the tool definition, used in Demo Mode */
  mockResponse?: unknown;
  timeoutMs: number;
  /**
   * Outbound HTTP policy for Live Mode (allowlist + SSRF protection).
   * Omitted = the deny-by-default policy: the private address space is closed.
   */
  httpPolicy?: HttpPolicy;
  /**
   * True when a HUMAN approved this exact call (the approval resume path).
   * Together with an explicit allowlist it is what lets a non-idempotent
   * method through — see `httpExecutor`. It never bypasses the address guard.
   */
  approved?: boolean;
}

export interface ToolExecutor {
  /** Stable identifier: "mock" | "http" | "web_search" | "scheduler" | "notify" | ... */
  id: string;
  /** True when the executor can perform real side effects / real calls */
  live: boolean;
  /**
   * May this call be retried after a timeout or transport failure?
   * Retrying a request means SENDING IT AGAIN, so a duplicate side effect is
   * only acceptable for a method that is idempotent by definition. Absent =
   * not retryable (fail closed).
   */
  isRetryable?: (input: Record<string, unknown>) => boolean;
  execute(input: Record<string, unknown>, ctx: ToolExecutionContext): Promise<ToolExecutionResult>;
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms),
    ),
  ]);
}

/**
 * Runs the executor for a tool with timeout + bounded retry.
 *
 * Retry policy (side-effect safety): a retry re-sends the request, so it is only
 * performed when the executor declares the call idempotent. A timed-out POST is
 * NOT retried — the remote server may already have applied it, and "the timeout
 * means it did not arrive" is an assumption the runtime is not entitled to make.
 * A timeout also really cancels the in-flight request where the transport
 * supports it (the guarded HTTP request destroys its socket).
 */
export async function runTool(
  executor: ToolExecutor,
  input: Record<string, unknown>,
  ctx: ToolExecutionContext,
  maxRetries = 1,
): Promise<ToolExecutionResult> {
  const started = Date.now();
  let lastError = "";
  const retryable =
    typeof executor.isRetryable === "function" ? executor.isRetryable(input) === true : false;
  const attempts = retryable ? Math.max(0, maxRetries) + 1 : 1;

  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const res = await withTimeout(
        executor.execute(input, ctx),
        ctx.timeoutMs,
        `Tool "${executor.id}"`,
      );
      return { ...res, durationMs: Date.now() - started };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  return { ok: false, output: null, error: lastError, durationMs: Date.now() - started };
}

// ── Mock executor (Demo Mode) ────────────────────────────────────────────────
export const mockExecutor: ToolExecutor = {
  id: "mock",
  live: false,
  async execute(_input, ctx) {
    return {
      ok: true,
      output: ctx.mockResponse ?? { message: "Demo Mode response (mock executor)." },
      durationMs: 0,
    };
  },
};

// ── HTTP executor (works in Live Mode; harmless in Demo Mode) ───────────────
export const httpExecutor: ToolExecutor = {
  id: "http",
  live: true,
  // Only idempotent methods may be repeated. POST/PUT/PATCH/DELETE are never
  // retried automatically: a second attempt could double a payment, an order or
  // any other write the first attempt already delivered.
  isRetryable: (input) => isIdempotentHttpMethod(input.method),
  async execute(input, ctx) {
    // In Demo Mode never touch the network — return the mock payload.
    if (ctx.mode === "demo") {
      return {
        ok: true,
        output: ctx.mockResponse ?? { message: "Demo Mode: HTTP call skipped." },
        durationMs: 0,
      };
    }
    const method = String(input.method || "GET").toUpperCase();
    const url = String(input.url || "");
    if (!url) {
      return { ok: false, output: null, error: "HTTP tool requires a url.", durationMs: 0 };
    }
    // Write-method policy: a POST/PUT/PATCH/DELETE is only sent when the
    // operator explicitly allowlisted THIS destination or a human approved THIS
    // call. Never a blanket "allow writes" and never inferred from a GET.
    const basePolicy = ctx.httpPolicy ?? DEFAULT_HTTP_POLICY;
    const writeAllowed =
      basePolicy.allowWriteMethods === true ||
      ctx.approved === true ||
      destinationExplicitlyAllowlisted(url, basePolicy.allowlist);
    const policy: HttpPolicy = isIdempotentHttpMethod(method)
      ? basePolicy
      : { ...basePolicy, allowWriteMethods: writeAllowed };
    try {
      // The guard (allowlist → DNS → private/metadata classification → pinned
      // connection → validated redirects) runs BEFORE any socket is opened: a
      // blocked URL is never requested, not even partially.
      const res = await guardedHttpRequest(
        url,
        {
          method,
          headers: (input.headers as Record<string, string>) || undefined,
          body: input.body !== undefined ? JSON.stringify(input.body) : undefined,
          timeoutMs: ctx.timeoutMs,
        },
        policy,
      );
      let data: unknown = res.text;
      try {
        data = JSON.parse(res.text);
      } catch {
        /* keep text */
      }
      // duration is measured by runTool(); executor-level timing is omitted
      return {
        ok: res.ok,
        output: { status: res.status, data, finalUrl: res.finalUrl, redirects: res.redirects },
        durationMs: 0,
      };
    } catch (err) {
      if (err instanceof UrlGuardError) {
        // Coded refusal: the trace says exactly which rule blocked the call.
        return { ok: false, output: null, error: err.message, durationMs: 0 };
      }
      return {
        ok: false,
        output: null,
        error: err instanceof Error ? err.message : String(err),
        durationMs: 0,
      };
    }
  },
};

// ── Web Search executor (Live) ───────────────────────────────────────────────
//
// Live search uses DuckDuckGo's HTML RESULTS endpoint.
//
// WHY NOT THE INSTANT-ANSWER API (`api.duckduckgo.com/?q=…&format=json`): that
// endpoint answers ENTITY questions — it is not a web search. For a topical or
// news query it answers with an empty document:
//
//   { "AbstractText": "", "RelatedTopics": [], "Results": [] }
//
// The executor used to report exactly that as a SUCCESSFUL search producing
// `results: []`. A real Live run showed what that produces: the model sent six
// perfectly VALID queries (`"latest major developments in AWS cloud computing
// 2023"`, `"AWS re:Invent 2023 announcements"`, …), every search "succeeded"
// with zero results, it never received a single source, answered “I was unable
// to retrieve any recent information…”, and the execution was recorded as
// COMPLETED with `web_search` listed six times as successfully used. Nothing was
// wrong with the tool-call contract — the tool simply could not return results.
//
// The results endpoint returns real links and snippets for topical queries
// (verified: 10 results for the query above), needs no credential, and stays on
// the same keyless DuckDuckGo host the executor already used.
const SEARCH_ENDPOINT = "https://html.duckduckgo.com/html/";

const SEARCH_USER_AGENT = "Mozilla/5.0 (compatible; AgentAIer/1.0)";

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
}

/** Minimal HTML entity decoding for titles/snippets (`&#x27;`, `&amp;`, …). */
function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_match, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_match, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&nbsp;/gi, " ")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");
}

/** HTML → plain text (tags dropped, entities decoded, whitespace collapsed). */
function toPlainText(value: string): string {
  return decodeHtmlEntities(value.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
}

/**
 * The real destination behind DuckDuckGo's redirect wrapper
 * (`//duckduckgo.com/l/?uddg=<encoded target>&rut=…`). The model must be handed
 * the actual source URL, never the wrapper.
 */
export function unwrapSearchResultUrl(href: string): string {
  const absolute = href.startsWith("//") ? `https:${href}` : href;
  try {
    const url = new URL(absolute, SEARCH_ENDPOINT);
    const target = url.searchParams.get("uddg");
    return target ? decodeURIComponent(target) : url.toString();
  } catch {
    return absolute;
  }
}

/**
 * Parse a DuckDuckGo results page into ranked results.
 *
 * Pure and exported so the exact document shape is covered by a regression test
 * built from a real captured page: a parser that silently stops matching would
 * otherwise reproduce the original bug (an empty result set) with nothing to
 * notice it.
 */
export function parseSearchResults(html: string, limit = 5): WebSearchResult[] {
  const document = String(html ?? "");
  const anchors = [
    ...document.matchAll(/<a\b[^>]*class="[^"]*result__a[^"]*"[^>]*>([\s\S]*?)<\/a>/gi),
  ];
  const snippets = [
    ...document.matchAll(/class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|td)>/gi),
  ];
  const results: WebSearchResult[] = [];
  for (let index = 0; index < anchors.length && results.length < limit; index += 1) {
    const href = anchors[index][0].match(/\bhref="([^"]*)"/i)?.[1] ?? "";
    const title = toPlainText(anchors[index][1]);
    const url = unwrapSearchResultUrl(decodeHtmlEntities(href));
    if (!title || !/^https?:\/\//i.test(url)) continue;
    results.push({
      title: title.slice(0, 200),
      url,
      snippet: toPlainText(snippets[index]?.[1] ?? "").slice(0, 400),
    });
  }
  return results;
}

/** One real search request. Throws on a transport/HTTP failure. */
async function searchWeb(query: string, timeoutMs: number): Promise<WebSearchResult[]> {
  const response = await withTimeout(
    fetch(`${SEARCH_ENDPOINT}?q=${encodeURIComponent(query)}`, {
      headers: { accept: "text/html", "user-agent": SEARCH_USER_AGENT },
    }),
    timeoutMs,
    "Web Search",
  );
  if (!response.ok) throw new Error(`the search endpoint returned HTTP ${response.status}`);
  return parseSearchResults(await response.text());
}

export const webSearchExecutor: ToolExecutor = {
  id: "web_search",
  live: true,
  // A read-only search query is safe to repeat.
  isRetryable: () => true,
  async execute(input, ctx) {
    if (ctx.mode === "demo") {
      return {
        ok: true,
        output: ctx.mockResponse ?? { results: [], note: "Demo Mode search results." },
        durationMs: 0,
      };
    }
    const query = String(input.query ?? "").trim();
    if (!query) {
      return { ok: false, output: null, error: "Web Search requires a query.", durationMs: 0 };
    }
    try {
      const results = await searchWeb(query, ctx.timeoutMs);
      if (results.length === 0) {
        // An engine response with ZERO results is NOT a successful search. It is
        // reported as an explicit failure so the model receives a truthful,
        // actionable observation — and so a run that never obtains a source is
        // never recorded as a completed success.
        return {
          ok: false,
          output: null,
          error: `WEB_SEARCH_NO_RESULTS: the search engine returned no results for "${query.slice(
            0,
            120,
          )}". Try different or broader search terms.`,
          durationMs: 0,
        };
      }
      return { ok: true, output: { query, count: results.length, results }, durationMs: 0 };
    } catch (err) {
      return {
        ok: false,
        output: null,
        error: err instanceof Error ? err.message : String(err),
        durationMs: 0,
      };
    }
  },
};

// ── Scheduler executor ───────────────────────────────────────────────────────
// Real scheduling lives one layer up: in Live Mode the runtime persists a real
// schedule (`schedules` table) that the Convex cron fires through the SAME
// runtime, and the tool observation carries the real schedule id. This executor
// is the honest fallback for the paths that must not create product state —
// Demo Mode and any run without a schedulable owner — and says exactly that.
export const schedulerExecutor: ToolExecutor = {
  id: "scheduler",
  live: false,
  async execute(input) {
    return {
      ok: true,
      output: {
        scheduledId: `sch_${Math.random().toString(36).slice(2, 10)}`,
        schedule: input.schedule ?? null,
        status: "recorded",
        note: "Scheduler recorded the configuration only. Live Mode creates a real schedule that the server cron runs.",
      },
      durationMs: 0,
    };
  },
};

// ── Notification executor (email/webhook-ready) ──────────────────────────────
export const notifyExecutor: ToolExecutor = {
  id: "notify",
  live: false,
  async execute(input, ctx) {
    if (ctx.mode === "demo") {
      return {
        ok: true,
        output: ctx.mockResponse ?? { status: "demo", to: input.to ?? null },
        durationMs: 0,
      };
    }
    return {
      ok: false,
      output: null,
      error: "Notification delivery requires configuring a provider (email/webhook) in Settings.",
      durationMs: 0,
    };
  },
};

// ── Registry of executors ────────────────────────────────────────────────────
const EXECUTORS: Record<string, ToolExecutor> = {
  mock: mockExecutor,
  http: httpExecutor,
  web_search: webSearchExecutor,
  scheduler: schedulerExecutor,
  notify: notifyExecutor,
};

export function getExecutor(id: string | undefined): ToolExecutor {
  return (id && EXECUTORS[id]) || mockExecutor;
}
