// ── AgentAIer engine: outbound HTTP safety (allowlist + SSRF guard) ───────────
//
// The HTTP tool takes its URL from a model. Without a guard that is a server
// side request forgery primitive: the model (or anything that can influence it)
// could aim the runtime at the cloud metadata service, at other services inside
// the private network, or at localhost.
//
// This module is the ONLY place that decides whether a URL may be requested:
//
//   1. scheme + credential check   — only http/https, never `user:pass@host`
//   2. domain allowlist            — when configured, nothing else is allowed
//   3. DNS resolution              — EVERY resolved address is classified
//   4. address classification      — loopback, RFC1918, link-local, ULA,
//                                    CGNAT, reserved and metadata addresses
//   5. DNS rebinding protection    — the validated address is PINNED for the
//                                    connection and re-verified after connect,
//                                    so a second resolution can never redirect
//                                    the socket into the private network
//   6. redirect validation         — every hop is re-validated from scratch
//                                    (allowlist + DNS + address classification),
//                                    and a redirect into a blocked target is
//                                    refused before it is followed
//
// Blocking is deny-by-default for the private address space; a trusted internal
// endpoint must be enabled explicitly through the policy (never implicitly).
// Nothing here is Convex-specific: the executors use it in Live Mode and the
// tests exercise it directly, with real sockets and an injectable resolver.

import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import type { IncomingHttpHeaders, RequestOptions } from "node:http";
import { request as httpsRequest } from "node:https";

// ── Errors ───────────────────────────────────────────────────────────────────

/** Every refusal carries a stable code so a trace can say WHY it was blocked. */
export class UrlGuardError extends Error {
  code: string;
  detail: string;
  constructor(code: string, detail: string) {
    super(`${code}: ${detail}`);
    this.code = code;
    this.detail = detail;
    this.name = "UrlGuardError";
  }
}

export const URL_GUARD_CODES = [
  "URL_INVALID",
  "URL_SCHEME_BLOCKED",
  "URL_CREDENTIALS_BLOCKED",
  "URL_NOT_ALLOWED",
  "SSRF_LOOPBACK_BLOCKED",
  "SSRF_PRIVATE_ADDRESS",
  "SSRF_LINK_LOCAL_ADDRESS",
  "SSRF_METADATA_ADDRESS",
  "SSRF_RESERVED_ADDRESS",
  "SSRF_DNS_FAILED",
  "SSRF_DNS_EMPTY",
  "SSRF_REBINDING_DETECTED",
  "URL_REDIRECT_BLOCKED",
  "URL_TOO_MANY_REDIRECTS",
  "URL_RESPONSE_TOO_LARGE",
  "URL_TIMEOUT",
  "URL_WRITE_NOT_ALLOWED",
] as const;

export type UrlGuardCode = (typeof URL_GUARD_CODES)[number];

/** HTTP methods that are safe to repeat: they cannot create a second effect. */
export const IDEMPOTENT_HTTP_METHODS = ["GET", "HEAD", "OPTIONS", "TRACE"];

/** True when repeating this HTTP call cannot duplicate a side effect. */
export function isIdempotentHttpMethod(method: unknown): boolean {
  return IDEMPOTENT_HTTP_METHODS.includes(String(method ?? "GET").toUpperCase());
}

// ── Policy ───────────────────────────────────────────────────────────────────

export interface HttpPolicy {
  /**
   * Domains the runtime may call. Empty = no domain restriction (the address
   * classification below still applies). Entries may be exact hosts
   * (`api.example.com`), wildcards (`*.example.com`) or host:port pairs.
   */
  allowlist: string[];
  /** Explicitly allow loopback/private/link-local targets (trusted network). */
  allowPrivateAddresses: boolean;
  /**
   * May NON-idempotent methods (POST/PUT/PATCH/DELETE) be sent?
   *
   * Secure default is NO: a write is a real side effect, so it is only sent to
   * an explicitly allowlisted destination or when a human approved THIS call
   * (the executor raises this flag per call — see `httpExecutor`). Absent or
   * false fails closed with `URL_WRITE_NOT_ALLOWED`.
   */
  allowWriteMethods?: boolean;
  maxRedirects: number;
  maxResponseBytes: number;
}

export const DEFAULT_HTTP_POLICY: HttpPolicy = {
  allowlist: [],
  allowPrivateAddresses: false,
  allowWriteMethods: false,
  maxRedirects: 3,
  maxResponseBytes: 512 * 1024,
};

/** Parse a comma/space separated allowlist. */
export function parseAllowlist(raw: string | undefined | null): string[] {
  return String(raw ?? "")
    .split(/[\s,]+/)
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
}

/**
 * Deployment policy. The allowlist and the private-address switch are operator
 * configuration (environment), never model output: the model can only pick a
 * URL inside what the operator already permitted, and the private space stays
 * closed unless the operator opens it deliberately.
 */
export function httpPolicyFromEnv(
  env: Record<string, string | undefined> = process.env,
): HttpPolicy {
  const allowPrivate = /^(1|true|yes|on)$/i.test(String(env.AGENT_HTTP_ALLOW_PRIVATE ?? ""));
  // Explicit operator switch for write methods to ANY public host. Left off, a
  // write still needs an explicitly allowlisted destination or an approval.
  const allowWrites = /^(1|true|yes|on)$/i.test(String(env.AGENT_HTTP_ALLOW_WRITE_METHODS ?? ""));
  const maxRedirects = Number(env.AGENT_HTTP_MAX_REDIRECTS);
  return {
    allowlist: parseAllowlist(env.AGENT_HTTP_ALLOWLIST),
    allowPrivateAddresses: allowPrivate,
    allowWriteMethods: allowWrites,
    maxRedirects:
      Number.isFinite(maxRedirects) && maxRedirects >= 0
        ? Math.min(10, Math.floor(maxRedirects))
        : DEFAULT_HTTP_POLICY.maxRedirects,
    maxResponseBytes: DEFAULT_HTTP_POLICY.maxResponseBytes,
  };
}

// ── IP classification ────────────────────────────────────────────────────────

export interface AddressVerdict {
  blocked: boolean;
  code: UrlGuardCode | "";
  reason: string;
}

const ALLOWED_ADDRESS: AddressVerdict = { blocked: false, code: "", reason: "" };

/** IPv4 dotted-quad → 4 bytes, or null. */
export function parseIpv4(text: string): number[] | null {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  const bytes: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    bytes.push(value);
  }
  return bytes;
}

/** IPv6 (with `::` compression and embedded IPv4) → 16 bytes, or null. */
export function parseIpv6(text: string): number[] | null {
  let input = text.trim().toLowerCase();
  if (input.startsWith("[") && input.endsWith("]")) input = input.slice(1, -1);
  if (input.includes("%")) input = input.split("%")[0]; // zone id
  if (!input.includes(":")) return null;

  // Embedded IPv4 tail (e.g. ::ffff:127.0.0.1) becomes two 16-bit groups.
  let tail: number[] = [];
  const lastColon = input.lastIndexOf(":");
  const afterLast = input.slice(lastColon + 1);
  if (afterLast.includes(".")) {
    const v4 = parseIpv4(afterLast);
    if (!v4) return null;
    tail = [(v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]];
    input = input.slice(0, lastColon);
    if (input === "") return null;
  }

  const parseGroups = (chunk: string): number[] | null => {
    if (chunk === "") return [];
    const out: number[] = [];
    for (const part of chunk.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
      out.push(parseInt(part, 16));
    }
    return out;
  };

  const doubleColon = input.indexOf("::");
  let groups16: number[] | null;
  if (doubleColon === -1) {
    const groups = parseGroups(input);
    if (!groups) return null;
    groups16 = [...groups, ...tail];
    if (groups16.length !== 8) return null;
  } else {
    const head = parseGroups(input.slice(0, doubleColon));
    const rest = parseGroups(input.slice(doubleColon + 2));
    if (!head || !rest) return null;
    const missing = 8 - (head.length + rest.length + tail.length);
    if (missing < 0) return null;
    groups16 = [...head, ...new Array(missing).fill(0), ...rest, ...tail];
  }

  const bytes: number[] = [];
  for (const group of groups16) bytes.push((group >> 8) & 0xff, group & 0xff);
  return bytes.length === 16 ? bytes : null;
}

/** True when the string is a literal IPv4/IPv6 address. */
export function isIpLiteral(host: string): boolean {
  return parseIpv4(host) !== null || parseIpv6(host) !== null;
}

const METADATA_V4 = ["169.254.169.254", "169.254.170.2", "100.100.100.200"];

/**
 * Classify one address: may the runtime connect to it?
 * Deny-by-default for everything that is not a public unicast address.
 */
export function classifyAddress(address: string): AddressVerdict {
  const raw = address.trim();
  const v4 = parseIpv4(raw);
  if (v4) {
    const [a, b] = v4;
    if (METADATA_V4.includes(raw)) {
      return { blocked: true, code: "SSRF_METADATA_ADDRESS", reason: "cloud metadata address" };
    }
    if (a === 127) return { blocked: true, code: "SSRF_LOOPBACK_BLOCKED", reason: "loopback" };
    if (a === 10) return { blocked: true, code: "SSRF_PRIVATE_ADDRESS", reason: "RFC1918 private" };
    if (a === 172 && b >= 16 && b <= 31) {
      return { blocked: true, code: "SSRF_PRIVATE_ADDRESS", reason: "RFC1918 private" };
    }
    if (a === 192 && b === 168) {
      return { blocked: true, code: "SSRF_PRIVATE_ADDRESS", reason: "RFC1918 private" };
    }
    if (a === 169 && b === 254) {
      return { blocked: true, code: "SSRF_LINK_LOCAL_ADDRESS", reason: "link-local" };
    }
    if (a === 0) return { blocked: true, code: "SSRF_RESERVED_ADDRESS", reason: "this-network" };
    if (a === 100 && b >= 64 && b <= 127) {
      return { blocked: true, code: "SSRF_RESERVED_ADDRESS", reason: "carrier-grade NAT" };
    }
    if (a === 192 && b === 0 && v4[2] === 0) {
      return { blocked: true, code: "SSRF_RESERVED_ADDRESS", reason: "IETF protocol assignments" };
    }
    if (a === 198 && (b === 18 || b === 19)) {
      return { blocked: true, code: "SSRF_RESERVED_ADDRESS", reason: "benchmarking" };
    }
    if (a >= 224) {
      return { blocked: true, code: "SSRF_RESERVED_ADDRESS", reason: "multicast/reserved" };
    }
    if (a === 192 && b === 0 && v4[2] === 2) {
      return { blocked: true, code: "SSRF_RESERVED_ADDRESS", reason: "TEST-NET-1" };
    }
    if (a === 198 && b === 51 && v4[2] === 100) {
      return { blocked: true, code: "SSRF_RESERVED_ADDRESS", reason: "TEST-NET-2" };
    }
    if (a === 203 && b === 0 && v4[2] === 113) {
      return { blocked: true, code: "SSRF_RESERVED_ADDRESS", reason: "TEST-NET-3" };
    }
    return ALLOWED_ADDRESS;
  }

  const v6 = parseIpv6(raw);
  if (v6) {
    const isZero = (from: number, to: number) => v6.slice(from, to).every((b) => b === 0);
    // ::ffff:a.b.c.d — an IPv4 address wearing an IPv6 hat: classify the IPv4.
    const mapped = v6.slice(0, 10).every((b) => b === 0) && v6[10] === 0xff && v6[11] === 0xff;
    if (mapped) return classifyAddress(`${v6[12]}.${v6[13]}.${v6[14]}.${v6[15]}`);

    const allZero = v6.every((b) => b === 0);
    if (allZero) return { blocked: true, code: "SSRF_RESERVED_ADDRESS", reason: "unspecified" };
    if (isZero(0, 15) && v6[15] === 1) {
      return { blocked: true, code: "SSRF_LOOPBACK_BLOCKED", reason: "IPv6 loopback" };
    }
    // fd00:ec2::254 — AWS metadata endpoint over IPv6.
    if (
      v6[0] === 0xfd &&
      v6[1] === 0x00 &&
      v6[2] === 0x0e &&
      v6[3] === 0xc2 &&
      v6.slice(4, 14).every((b) => b === 0) &&
      v6[14] === 0x02 &&
      v6[15] === 0x54
    ) {
      return { blocked: true, code: "SSRF_METADATA_ADDRESS", reason: "cloud metadata address" };
    }
    if ((v6[0] & 0xfe) === 0xfc) {
      return { blocked: true, code: "SSRF_PRIVATE_ADDRESS", reason: "unique local (fc00::/7)" };
    }
    if (v6[0] === 0xfe && (v6[1] & 0xc0) === 0x80) {
      return { blocked: true, code: "SSRF_LINK_LOCAL_ADDRESS", reason: "IPv6 link-local" };
    }
    if (v6[0] === 0xff) {
      return { blocked: true, code: "SSRF_RESERVED_ADDRESS", reason: "IPv6 multicast" };
    }
    if (v6[0] === 0x20 && v6[1] === 0x01 && v6[2] === 0x0d && v6[3] === 0xb8) {
      return { blocked: true, code: "SSRF_RESERVED_ADDRESS", reason: "documentation" };
    }
    return ALLOWED_ADDRESS;
  }

  return { blocked: false, code: "", reason: "" };
}

/** True when the address is safe to call (used by the tests and the guard). */
export function isPublicAddress(address: string): boolean {
  return !classifyAddress(address).blocked;
}

// ── Allowlist ────────────────────────────────────────────────────────────────

/**
 * Match a host against one allowlist entry.
 * `example.com` matches the host and any subdomain; `*.example.com` matches
 * subdomains only; `example.com:8443` / `[::1]:8443` also pin the port.
 */
export function hostMatchesEntry(hostname: string, port: string, entry: string): boolean {
  const normalized = hostname.toLowerCase().replace(/\.$/, "");
  const lower = entry.toLowerCase().replace(/\.$/, "");
  const lastColon = lower.lastIndexOf(":");
  const hasPort = lastColon > 0 && /^\d+$/.test(lower.slice(lastColon + 1));
  const entryHost = hasPort ? lower.slice(0, lastColon) : lower;
  if (hasPort && entry.slice(lastColon + 1) !== port) return false;
  if (entryHost.startsWith("*.")) {
    const suffix = entryHost.slice(2);
    // A wildcard covers subdomains only, never the bare domain itself.
    return normalized.endsWith(`.${suffix}`);
  }
  return normalized === entryHost || normalized.endsWith(`.${entryHost}`);
}

/** True when the host is permitted (empty allowlist = no domain restriction). */
export function hostAllowed(hostname: string, port: string, allowlist: string[]): boolean {
  if (allowlist.length === 0) return true;
  return allowlist.some((entry) => hostMatchesEntry(hostname, port, entry));
}

/**
 * True when this destination is EXPLICITLY named by the operator's allowlist.
 * Unlike `hostAllowed`, an empty allowlist never counts as explicit consent.
 */
export function destinationExplicitlyAllowlisted(
  rawUrl: string,
  allowlist: string[],
): boolean {
  if (allowlist.length === 0) return false;
  let url: URL;
  try {
    url = new URL(String(rawUrl));
  } catch {
    return false;
  }
  return hostAllowed(url.hostname.toLowerCase(), url.port, allowlist);
}

// ── Target validation ────────────────────────────────────────────────────────

export interface ResolvedAddress {
  address: string;
  family: number;
}

export type DnsResolver = (hostname: string) => Promise<ResolvedAddress[]>;

/** Real DNS resolution: EVERY answer is returned so all of them get checked. */
export const nodeDnsResolver: DnsResolver = async (hostname) => {
  const rows = await dnsLookup(hostname, { all: true, verbatim: true });
  return rows.map((row) => ({ address: row.address, family: row.family }));
};

export interface ValidatedTarget {
  url: URL;
  /** The address the connection is pinned to (DNS rebinding protection). */
  pinned: ResolvedAddress;
  /** All addresses DNS returned (all of them were classified). */
  resolved: ResolvedAddress[];
}

/**
 * A blocked address is refused even when the private space is opened for the
 * deployment: the cloud metadata service is never a legitimate target.
 */
function isBlocked(verdict: AddressVerdict, policy: HttpPolicy): boolean {
  if (!verdict.blocked) return false;
  if (verdict.code === "SSRF_METADATA_ADDRESS") return true;
  return !policy.allowPrivateAddresses;
}

function blockedVerdict(verdict: AddressVerdict, host: string, address: string): never {
  throw new UrlGuardError(
    (verdict.code || "SSRF_PRIVATE_ADDRESS") as UrlGuardCode,
    `Refusing to call "${host}": ${address} is a ${verdict.reason}. Private, loopback, link-local and metadata targets are blocked by the outbound HTTP guard.`,
  );
}

/**
 * Decide whether one URL may be requested and on which address it must be
 * pinned. Throws UrlGuardError with a stable code otherwise.
 */
export async function validateTarget(
  rawUrl: string,
  policy: HttpPolicy = DEFAULT_HTTP_POLICY,
  resolve: DnsResolver = nodeDnsResolver,
): Promise<ValidatedTarget> {
  let url: URL;
  try {
    url = new URL(String(rawUrl));
  } catch {
    throw new UrlGuardError("URL_INVALID", `"${String(rawUrl).slice(0, 120)}" is not a valid URL.`);
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new UrlGuardError(
      "URL_SCHEME_BLOCKED",
      `Scheme "${url.protocol}" is not allowed: only http and https may be requested.`,
    );
  }
  if (url.username || url.password) {
    throw new UrlGuardError(
      "URL_CREDENTIALS_BLOCKED",
      "URLs with embedded credentials (user:password@host) are refused.",
    );
  }

  const host = url.hostname.toLowerCase();
  if (!host) throw new UrlGuardError("URL_INVALID", "The URL has no host.");

  if (!hostAllowed(host, url.port, policy.allowlist)) {
    throw new UrlGuardError(
      "URL_NOT_ALLOWED",
      `"${host}" is not on the outbound allowlist${
        policy.allowlist.length > 0 ? ` (${policy.allowlist.join(", ")})` : ""
      }.`,
    );
  }

  // Literal address: classify it directly, no DNS involved.
  if (isIpLiteral(host)) {
    const verdict = classifyAddress(host);
    if (isBlocked(verdict, policy)) blockedVerdict(verdict, host, host);
    const family = parseIpv4(host) ? 4 : 6;
    return { url, pinned: { address: host, family }, resolved: [{ address: host, family }] };
  }

  let resolved: ResolvedAddress[];
  try {
    resolved = await resolve(host);
  } catch (err) {
    throw new UrlGuardError(
      "SSRF_DNS_FAILED",
      `Could not resolve "${host}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (resolved.length === 0) {
    throw new UrlGuardError("SSRF_DNS_EMPTY", `"${host}" did not resolve to any address.`);
  }

  // EVERY answer is checked: a host that resolves to one public and one private
  // address is refused, not silently connected to the public one.
  for (const row of resolved) {
    const verdict = classifyAddress(row.address);
    if (isBlocked(verdict, policy)) blockedVerdict(verdict, host, row.address);
  }

  const pinned = resolved.find((row) => !classifyAddress(row.address).blocked) ?? resolved[0];
  return { url, pinned, resolved };
}

// ── Guarded HTTP request ─────────────────────────────────────────────────────

export interface GuardedRequestInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}

export interface GuardedResponse {
  status: number;
  ok: boolean;
  headers: IncomingHttpHeaders;
  text: string;
  /** Final URL after following (validated) redirects. */
  finalUrl: string;
  redirects: number;
  pinnedAddress: string;
}

/** A `lookup` that always answers with the PINNED, already validated address. */
function pinnedLookup(pinned: ResolvedAddress) {
  return (
    _hostname: string,
    options: unknown,
    callback: (...args: unknown[]) => void,
  ): void => {
    const all = typeof options === "object" && options !== null && "all" in options && !!(options as { all?: boolean }).all;
    if (all) callback(null, [{ address: pinned.address, family: pinned.family }]);
    else callback(null, pinned.address, pinned.family);
  };
}

function normalizeAddress(address: string | undefined): string {
  const value = String(address ?? "").toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(value);
  return mapped ? mapped[1] : value;
}

interface RawResponse {
  status: number;
  headers: IncomingHttpHeaders;
  text: string;
}

/** One guarded hop: the socket is pinned to the validated address. */
function requestOnce(
  url: URL,
  pinned: ResolvedAddress,
  init: GuardedRequestInit,
  maxBytes: number,
): Promise<RawResponse> {
  return new Promise<RawResponse>((resolve, reject) => {
    const isHttps = url.protocol === "https:";
    const options: RequestOptions = {
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || (isHttps ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method: init.method || "GET",
      headers: init.headers,
      // No connection reuse across targets, and a pinned resolver so a second
      // DNS answer can never move the socket.
      agent: false,
      lookup: pinnedLookup(pinned) as never,
    };

    const request = (isHttps ? httpsRequest : httpRequest)(options, (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) {
          response.destroy(new UrlGuardError("URL_RESPONSE_TOO_LARGE", `Response exceeded ${maxBytes} bytes.`));
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => {
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          text: Buffer.concat(chunks).toString("utf8"),
        });
      });
      response.on("error", reject);
    });

    request.on("socket", (socket) => {
      socket.on("connect", () => {
        const remote = normalizeAddress(socket.remoteAddress);
        const expected = normalizeAddress(pinned.address);
        if (remote && expected && remote !== expected) {
          // The socket did NOT land on the validated address: refuse it.
          request.destroy(
            new UrlGuardError(
              "SSRF_REBINDING_DETECTED",
              `Connection landed on ${remote} instead of the validated ${expected}.`,
            ),
          );
        }
      });
    });

    const timeoutMs = init.timeoutMs ?? 30_000;
    request.setTimeout(timeoutMs, () => {
      request.destroy(new UrlGuardError("URL_TIMEOUT", `No response within ${timeoutMs}ms.`));
    });
    request.on("error", reject);

    if (init.body !== undefined) request.write(init.body);
    request.end();
  });
}

/**
 * Perform an HTTP request through the guard.
 *
 * The URL and EVERY redirect destination are validated (allowlist + DNS +
 * address classification) and the connection is pinned to the validated
 * address, so a name that flips to a private address between check and connect
 * cannot reach it.
 */
export async function guardedHttpRequest(
  rawUrl: string,
  init: GuardedRequestInit = {},
  policy: HttpPolicy = DEFAULT_HTTP_POLICY,
  deps: { resolve?: DnsResolver } = {},
): Promise<GuardedResponse> {
  const resolve = deps.resolve ?? nodeDnsResolver;
  let current = String(rawUrl);
  let method = (init.method || "GET").toUpperCase();
  let body = init.body;
  let redirects = 0;
  let pinnedAddress = "";

  // ── Write-method policy (checked BEFORE a socket exists) ──
  // A POST/PUT/PATCH/DELETE is a side effect, not a read. Unless the policy was
  // explicitly raised for this call (allowlisted destination or human-approved
  // call — see the HTTP executor), it is refused here rather than sent and
  // regretted.
  if (!isIdempotentHttpMethod(method) && policy.allowWriteMethods !== true) {
    throw new UrlGuardError(
      "URL_WRITE_NOT_ALLOWED",
      `Method "${method}" is not allowed: a non-idempotent call requires an explicitly allowlisted destination or human approval.`,
    );
  }

  for (;;) {
    const validated = await validateTarget(current, policy, resolve);
    pinnedAddress = validated.pinned.address;

    const response = await requestOnce(
      validated.url,
      validated.pinned,
      { method, headers: init.headers, body, timeoutMs: init.timeoutMs },
      policy.maxResponseBytes,
    );

    const location = response.headers.location;
    const isRedirect = [301, 302, 303, 307, 308].includes(response.status) && !!location;
    if (!isRedirect) {
      return {
        status: response.status,
        ok: response.status >= 200 && response.status < 300,
        headers: response.headers,
        text: response.text,
        finalUrl: validated.url.toString(),
        redirects,
        pinnedAddress,
      };
    }

    if (redirects >= policy.maxRedirects) {
      throw new UrlGuardError(
        "URL_TOO_MANY_REDIRECTS",
        `More than ${policy.maxRedirects} redirects were followed.`,
      );
    }

    // Re-validate the destination BEFORE it is requested: a redirect into the
    // private network (or a non-allowlisted domain) is never followed.
    let next: string;
    try {
      next = new URL(String(location), validated.url).toString();
    } catch {
      throw new UrlGuardError("URL_REDIRECT_BLOCKED", `The redirect target "${String(location)}" is not a valid URL.`);
    }
    try {
      await validateTarget(next, policy, resolve);
    } catch (err) {
      if (err instanceof UrlGuardError) {
        throw new UrlGuardError(
          "URL_REDIRECT_BLOCKED",
          `The redirect to "${next}" was refused (${err.code}).`,
        );
      }
      throw err;
    }

    redirects += 1;
    if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === "POST")) {
      // Browsers downgrade POST → GET on 301/302/303; 307/308 keep the method.
      method = "GET";
      body = undefined;
    }
    current = next;
  }
}
