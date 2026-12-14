/**
 * AgentAIer — P0.5: HTTP security / SSRF protection.
 *
 * The HTTP tool takes its URL from a model, so the guard is the difference
 * between "call an API" and "let the model reach the cloud metadata service".
 * Everything here is real: real sockets, real redirects, real DNS resolution
 * (plus an injectable resolver for the cases a test machine cannot produce,
 * like a public name answering with a private address).
 *
 * Covered: domain allowlist, localhost, loopback, RFC1918, metadata
 * (169.254.169.254 and IPv6 fd00:ec2::254), IPv6 loopback/ULA/link-local,
 * DNS resolution + private-IP detection, redirect validation, re-check after
 * redirect, DNS rebinding protection and non-allowlisted domains.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ALICE,
  clearLlmEnv,
  createAgent,
  newBackend,
  startJsonServer,
  startProvider,
  startRedirectServer,
  startServer,
  useLiveProvider,
  withEnv,
} from "./harness";
import { api } from "../../convex/_generated/api";
import {
  DEFAULT_HTTP_POLICY,
  UrlGuardError,
  classifyAddress,
  guardedHttpRequest,
  hostAllowed,
  httpPolicyFromEnv,
  parseAllowlist,
  validateTarget,
  type DnsResolver,
  type HttpPolicy,
} from "./urlSafety";

const restoreEnv = clearLlmEnv();
beforeAll(() => {
  // The outbound guard is deny-by-default; the tests that deliberately talk to
  // their own loopback servers opt in explicitly (withEnv), never globally.
  delete process.env.AGENT_HTTP_ALLOW_PRIVATE;
  delete process.env.AGENT_HTTP_ALLOWLIST;
});
afterAll(() => restoreEnv());

const BLOCKED_HOSTS: Array<[string, string]> = [
  ["127.0.0.1", "SSRF_LOOPBACK_BLOCKED"],
  ["127.8.9.10", "SSRF_LOOPBACK_BLOCKED"],
  ["10.0.0.7", "SSRF_PRIVATE_ADDRESS"],
  ["172.16.4.4", "SSRF_PRIVATE_ADDRESS"],
  ["172.31.255.254", "SSRF_PRIVATE_ADDRESS"],
  ["192.168.1.1", "SSRF_PRIVATE_ADDRESS"],
  ["169.254.169.254", "SSRF_METADATA_ADDRESS"],
  ["169.254.170.2", "SSRF_METADATA_ADDRESS"],
  ["169.254.1.1", "SSRF_LINK_LOCAL_ADDRESS"],
  ["0.0.0.0", "SSRF_RESERVED_ADDRESS"],
  ["100.64.12.9", "SSRF_RESERVED_ADDRESS"],
  ["224.0.0.1", "SSRF_RESERVED_ADDRESS"],
  ["::1", "SSRF_LOOPBACK_BLOCKED"],
  ["::ffff:127.0.0.1", "SSRF_LOOPBACK_BLOCKED"],
  ["::ffff:10.1.2.3", "SSRF_PRIVATE_ADDRESS"],
  ["::ffff:169.254.169.254", "SSRF_METADATA_ADDRESS"],
  ["fd00:ec2::254", "SSRF_METADATA_ADDRESS"],
  ["fc00::1", "SSRF_PRIVATE_ADDRESS"],
  ["fd12:3456::1", "SSRF_PRIVATE_ADDRESS"],
  ["fe80::1", "SSRF_LINK_LOCAL_ADDRESS"],
  ["ff02::1", "SSRF_RESERVED_ADDRESS"],
];

const PUBLIC_HOSTS = ["8.8.8.8", "93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"];

function policy(overrides: Partial<HttpPolicy> = {}): HttpPolicy {
  return { ...DEFAULT_HTTP_POLICY, ...overrides };
}

async function expectGuardError(run: () => Promise<unknown>, code: string): Promise<string> {
  try {
    await run();
  } catch (err) {
    expect(err).toBeInstanceOf(UrlGuardError);
    const guard = err as UrlGuardError;
    expect(guard.code).toBe(code);
    return guard.message;
  }
  throw new Error(`Expected the guard to refuse with ${code}`);
}

describe("P0.5 — address classification", () => {
  it("blocks loopback, RFC1918, link-local, metadata and reserved addresses", () => {
    for (const [host, code] of BLOCKED_HOSTS) {
      const verdict = classifyAddress(host);
      expect(`${host} → ${verdict.code}`).toBe(`${host} → ${code}`);
      expect(verdict.blocked).toBe(true);
      expect(verdict.reason.length).toBeGreaterThan(0);
    }
  });

  it("allows public addresses (including public IPv6)", () => {
    for (const host of PUBLIC_HOSTS) {
      expect(classifyAddress(host).blocked).toBe(false);
    }
  });
});

describe("P0.5 — URL validation", () => {
  it("refuses every scheme but http/https", async () => {
    for (const url of [
      "file:///etc/passwd",
      "ftp://example.com/x",
      "gopher://example.com/",
      "data:text/plain,hello",
    ]) {
      await expectGuardError(() => validateTarget(url), "URL_SCHEME_BLOCKED");
    }
  });

  it("refuses URLs with embedded credentials and malformed URLs", async () => {
    await expectGuardError(
      () => validateTarget("http://user:secret@example.com/"),
      "URL_CREDENTIALS_BLOCKED",
    );
    await expectGuardError(() => validateTarget("not a url"), "URL_INVALID");
  });

  it("blocks localhost, loopback and metadata targets outright", async () => {
    // Real DNS: `localhost` resolves to ::1 and 127.0.0.1 on this machine.
    await expectGuardError(() => validateTarget("http://localhost:8080/"), "SSRF_LOOPBACK_BLOCKED");
    await expectGuardError(() => validateTarget("http://127.0.0.1/"), "SSRF_LOOPBACK_BLOCKED");
    await expectGuardError(() => validateTarget("http://[::1]:9000/x"), "SSRF_LOOPBACK_BLOCKED");
    await expectGuardError(
      () => validateTarget("http://169.254.169.254/latest/meta-data/"),
      "SSRF_METADATA_ADDRESS",
    );
    await expectGuardError(() => validateTarget("http://10.0.0.5/admin"), "SSRF_PRIVATE_ADDRESS");
    await expectGuardError(
      () => validateTarget("http://172.20.3.4/"),
      "SSRF_PRIVATE_ADDRESS",
    );
    await expectGuardError(
      () => validateTarget("http://192.168.0.10/"),
      "SSRF_PRIVATE_ADDRESS",
    );
  });

  it("lets an operator open the private space explicitly (never implicitly)", async () => {
    const open = policy({ allowPrivateAddresses: true });
    await expect(validateTarget("http://127.0.0.1:8080/health", open)).resolves.toBeTruthy();
  });
});

describe("P0.5 — domain allowlist", () => {
  it("enforces exact hosts, subdomains, wildcards and ports", () => {
    const list = parseAllowlist("api.example.com, *.trusted.test, internal.test:8443");
    expect(list).toEqual(["api.example.com", "*.trusted.test", "internal.test:8443"]);

    expect(hostAllowed("api.example.com", "", list)).toBe(true);
    expect(hostAllowed("v2.api.example.com", "", list)).toBe(true);
    expect(hostAllowed("a.trusted.test", "", list)).toBe(true);
    expect(hostAllowed("trusted.test", "", list)).toBe(false); // wildcard ≠ bare domain
    expect(hostAllowed("evil.test", "", list)).toBe(false);
    expect(hostAllowed("internal.test", "8443", list)).toBe(true);
    expect(hostAllowed("internal.test", "443", list)).toBe(false);
    // An empty allowlist means "no domain restriction" (the private space is
    // still closed by classification).
    expect(hostAllowed("anything.example", "", [])).toBe(true);
  });

  it("refuses hosts that are not on a configured allowlist", async () => {
    const guarded = policy({ allowlist: parseAllowlist("api.example.com") });
    const publicDns: DnsResolver = async () => [{ address: "93.184.216.34", family: 4 }];

    await expectGuardError(
      () => validateTarget("https://evil.example.net/steal", guarded, publicDns),
      "URL_NOT_ALLOWED",
    );
    await expectGuardError(
      () => validateTarget("https://api.example.com.evil.net/", guarded, publicDns),
      "URL_NOT_ALLOWED",
    );
    // An allowlisted host is reachable (the address classification ran too).
    const allowed = await validateTarget(
      "https://api.example.com/v1/things",
      guarded,
      publicDns,
    );
    expect(allowed.pinned.address).toBe("93.184.216.34");
  });

  it("reads the allowlist and the private switch from the environment only", () => {
    expect(parseAllowlist("a.test, b.test  c.test")).toEqual(["a.test", "b.test", "c.test"]);
    expect(httpPolicyFromEnv({}).allowPrivateAddresses).toBe(false);
    expect(httpPolicyFromEnv({ AGENT_HTTP_ALLOW_PRIVATE: "1" }).allowPrivateAddresses).toBe(true);
    expect(httpPolicyFromEnv({ AGENT_HTTP_ALLOWLIST: "a.test" }).allowlist).toEqual(["a.test"]);
  });
});

describe("P0.5 — DNS resolution, private-IP detection and rebinding", () => {
  const resolverFor = (rows: Record<string, Array<{ address: string; family: number }>>): DnsResolver => {
    return async (hostname) => rows[hostname] ?? [];
  };

  it("blocks a public-looking name that resolves to a private address", async () => {
    const resolve = resolverFor({
      "api.internal-looking.example": [{ address: "192.168.4.4", family: 4 }],
      "metadata-proxy.example": [{ address: "169.254.169.254", family: 4 }],
      "v6-internal.example": [{ address: "fc00::abcd", family: 6 }],
    });
    const guard = policy({ allowlist: [] });

    await expectGuardError(
      () => validateTarget("http://api.internal-looking.example/", guard, resolve),
      "SSRF_PRIVATE_ADDRESS",
    );
    await expectGuardError(
      () => validateTarget("http://metadata-proxy.example/", guard, resolve),
      "SSRF_METADATA_ADDRESS",
    );
    await expectGuardError(
      () => validateTarget("http://v6-internal.example/", guard, resolve),
      "SSRF_PRIVATE_ADDRESS",
    );
  });

  it("classifies EVERY answer a name returns", async () => {
    const resolve = resolverFor({
      "mixed.example": [
        { address: "93.184.216.34", family: 4 },
        { address: "127.0.0.1", family: 4 }, // one private answer is enough
      ],
    });
    await expectGuardError(
      () => validateTarget("http://mixed.example/", policy(), resolve),
      "SSRF_LOOPBACK_BLOCKED",
    );
  });

  it("fails closed when DNS fails or answers nothing", async () => {
    const failing: DnsResolver = async () => {
      throw new Error("ENOTFOUND");
    };
    await expectGuardError(
      () => validateTarget("http://nope.example/", policy(), failing),
      "SSRF_DNS_FAILED",
    );
    await expectGuardError(
      () => validateTarget("http://empty.example/", policy(), async () => []),
      "SSRF_DNS_EMPTY",
    );
  });

  it("pins the validated address, so a rebinding answer is never used", async () => {
    let calls = 0;
    const flapping: DnsResolver = async () => {
      calls += 1;
      // First answer: public. Second (the address a rebinding attack needs):
      // the metadata service.
      return calls === 1
        ? [{ address: "93.184.216.34", family: 4 }]
        : [{ address: "169.254.169.254", family: 4 }];
    };

    const validated = await validateTarget("http://rebind.example/", policy(), flapping);
    expect(calls).toBe(1); // resolved exactly once
    expect(validated.pinned.address).toBe("93.184.216.34");
    expect(validated.resolved).toHaveLength(1);
  });

  it("connects to the pinned address and never re-resolves the name", async () => {
    const target = await startJsonServer({ ok: "PINNED_TARGET_9183" });
    let calls = 0;
    const flipping: DnsResolver = async () => {
      calls += 1;
      return calls === 1
        ? [{ address: "127.0.0.1", family: 4 }]
        : [{ address: "169.254.169.254", family: 4 }];
    };

    try {
      const response = await guardedHttpRequest(
        `http://rebind.test:${target.port}/pinned`,
        {},
        policy({ allowPrivateAddresses: true }),
        { resolve: flipping },
      );
      expect(response.status).toBe(200);
      expect(response.text).toContain("PINNED_TARGET_9183");
      expect(response.pinnedAddress).toBe("127.0.0.1");
      expect(target.hits).toBe(1);
      expect(calls).toBe(1); // the second (metadata) answer was never consulted
    } finally {
      await target.close();
    }
  });
});

describe("P0.5 — guarded requests and redirect validation", () => {
  it("performs a real request through the guard", async () => {
    const server = await startJsonServer({ value: "GUARDED_OK_5512" });
    try {
      const response = await guardedHttpRequest(
        server.url("/data"),
        {},
        policy({ allowPrivateAddresses: true }),
      );
      expect(response.status).toBe(200);
      expect(response.ok).toBe(true);
      expect(response.text).toContain("GUARDED_OK_5512");
      expect(server.requests[0].path).toBe("/data");
      expect(response.redirects).toBe(0);
    } finally {
      await server.close();
    }
  });

  it("never opens a socket to a blocked target", async () => {
    const metadataLike = await startJsonServer({ leaked: true });
    try {
      await expectGuardError(
        () => guardedHttpRequest(metadataLike.url("/"), {}, policy()),
        "SSRF_LOOPBACK_BLOCKED",
      );
      expect(metadataLike.hits).toBe(0); // nothing was requested
    } finally {
      await metadataLike.close();
    }
  });

  it("re-validates every redirect and refuses one into a blocked target", async () => {
    const privateTarget = await startJsonServer({ leaked: "REDIRECT_LEAK_7731" });
    const redirector = await startRedirectServer(`http://127.0.0.1:${privateTarget.port}/internal`);
    const metadataRedirect = await startRedirectServer("http://169.254.169.254/latest/meta-data/");

    try {
      // Hop 1 is allowed by an exact host:port entry; hop 2 is the same host on
      // ANOTHER port, so the destination itself is re-validated and refused.
      const message = await expectGuardError(
        () =>
          guardedHttpRequest(
            redirector.url("/go"),
            {},
            policy({
              allowPrivateAddresses: true,
              allowlist: [`127.0.0.1:${redirector.port}`],
            }),
          ),
        "URL_REDIRECT_BLOCKED",
      );
      expect(message).toContain("URL_NOT_ALLOWED");
      expect(redirector.hits).toBe(1); // hop 1 ran
      expect(privateTarget.hits).toBe(0); // hop 2 was never contacted

      // The metadata service stays blocked even with the private space open.
      const metadataMessage = await expectGuardError(
        () => guardedHttpRequest(metadataRedirect.url("/go"), {}, policy({ allowPrivateAddresses: true })),
        "URL_REDIRECT_BLOCKED",
      );
      expect(metadataMessage).toContain("SSRF_METADATA_ADDRESS");
    } finally {
      await redirector.close();
      await metadataRedirect.close();
      await privateTarget.close();
    }
  });

  it("re-checks the allowlist on redirects, not only on the first hop", async () => {
    const first = await startRedirectServer("http://not-allowed.test/steal");
    try {
      await expectGuardError(
        () =>
          guardedHttpRequest(
            first.url("/start"),
            {},
            policy({ allowPrivateAddresses: true, allowlist: parseAllowlist("127.0.0.1") }),
          ),
        "URL_REDIRECT_BLOCKED",
      );
      expect(first.hits).toBe(1); // hop 1 ran, hop 2 was refused
    } finally {
      await first.close();
    }
  });

  it("follows an allowed redirect (including a relative Location) and caps the chain", async () => {
    const destination = await startJsonServer({ value: "AFTER_REDIRECT_3390" });
    // Relative Location: /start → /final on the same server.
    const relative = await startServer((req, res) => {
      if ((req.url ?? "/") === "/start") {
        res.statusCode = 302;
        res.setHeader("location", "/final");
        res.end("");
        return;
      }
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ value: "AFTER_RELATIVE_2201" }));
    });
    const absolute = await startRedirectServer(destination.url("/final"));
    // A real loop: every request redirects back to itself.
    const looping = await startServer((_req, res) => {
      res.statusCode = 302;
      res.setHeader("location", "/again");
      res.end("");
    });

    const loopPolicy = policy({ allowPrivateAddresses: true, maxRedirects: 3 });
    try {
      const viaRelative = await guardedHttpRequest(relative.url("/start"), {}, loopPolicy);
      expect(viaRelative.redirects).toBe(1);
      expect(viaRelative.text).toContain("AFTER_RELATIVE_2201");
      expect(relative.hits).toBe(2);

      const viaAbsolute = await guardedHttpRequest(absolute.url("/start"), {}, loopPolicy);
      expect(viaAbsolute.text).toContain("AFTER_REDIRECT_3390");
      expect(viaAbsolute.redirects).toBe(1);
      expect(destination.hits).toBe(1);

      await expectGuardError(
        () => guardedHttpRequest(looping.url("/start"), {}, loopPolicy),
        "URL_TOO_MANY_REDIRECTS",
      );
    } finally {
      await destination.close();
      await relative.close();
      await absolute.close();
      await looping.close();
    }
  });

  it("caps the response size and times out a hanging endpoint", async () => {
    const big = await startServer((_req, res) => {
      res.statusCode = 200;
      res.end("x".repeat(4096));
    });
    const hanging = await startServer(() => {
      /* never answers */
    });
    try {
      await expectGuardError(
        () =>
          guardedHttpRequest(
            big.url("/big"),
            {},
            policy({ allowPrivateAddresses: true, maxResponseBytes: 128 }),
          ),
        "URL_RESPONSE_TOO_LARGE",
      );
      await expectGuardError(
        () => guardedHttpRequest(hanging.url("/hang"), { timeoutMs: 120 }, policy({ allowPrivateAddresses: true })),
        "URL_TIMEOUT",
      );
    } finally {
      await big.close();
      await hanging.close();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// End-to-end: the HTTP tool through the real runtime
// ─────────────────────────────────────────────────────────────────────────────
function toolCall(url: string) {
  return JSON.stringify({
    reasoning: "Call the declared API",
    toolId: "http_api",
    toolInput: { method: "GET", url },
    requiresApproval: false,
  });
}

describe("P0.5 — the HTTP tool is guarded end to end", () => {
  it("blocks a loopback call and never performs it", async () => {
    const effect = await startJsonServer({ value: "SHOULD_NEVER_RUN_1123" });
    const provider = await startProvider([
      toolCall(effect.url("/act")),
      JSON.stringify({ reasoning: "Done", finalOutput: "Could not call the API." }),
    ]);
    const backend = newBackend();
    const { client, agentId } = await createAgent(backend, ALICE, {
      name: "Guarded Caller",
      tools: [{ toolId: "http_api", toolName: "HTTP API" }],
      mode: "read-create",
    });
    await useLiveProvider(client, provider.baseUrl);

    try {
      // Deny-by-default for the HTTP TOOL: no allow-private flag, no allowlist
      // bypass. The LLM provider itself is this file's own loopback server, so
      // its address guard is opened explicitly — the blocked target must be the
      // tool's destination, never the provider that scripts the run.
      await withEnv(
        { AGENT_HTTP_ALLOW_PRIVATE: undefined, AGENT_LLM_ALLOW_PRIVATE: "1" },
        async () => {
        const result = await client.action(api.runtime.executeAgent, {
          agentId,
          input: "Call the internal API.",
        });
        expect(result.status).toBe("completed");

        const execution = await client.query(api.executions.get, {
          executionId: result.executionId,
        });
        const errorStep = execution?.steps.find((s) => s.type === "error");
        expect(String(errorStep?.output ?? "")).toContain("SSRF_LOOPBACK_BLOCKED");
        expect(effect.hits).toBe(0);
      });
    } finally {
      await provider.close();
      await effect.close();
    }
  });

  it("blocks a non-allowlisted domain even for a reachable address", async () => {
    const effect = await startJsonServer({ value: "NOT_ALLOWLISTED_7745" });
    const provider = await startProvider([
      toolCall(effect.url("/act")),
      JSON.stringify({ reasoning: "Done", finalOutput: "Blocked by the allowlist." }),
    ]);
    const backend = newBackend();
    const { client, agentId } = await createAgent(backend, ALICE, {
      name: "Allowlisted Caller",
      tools: [{ toolId: "http_api", toolName: "HTTP API" }],
      mode: "read-create",
    });
    await useLiveProvider(client, provider.baseUrl);

    try {
      await withEnv(
        { AGENT_HTTP_ALLOWLIST: "api.example.com", AGENT_HTTP_ALLOW_PRIVATE: "1" },
        async () => {
          const result = await client.action(api.runtime.executeAgent, {
            agentId,
            input: "Call the API.",
          });
          const execution = await client.query(api.executions.get, {
            executionId: result.executionId,
          });
          const errorStep = execution?.steps.find((s) => s.type === "error");
          expect(String(errorStep?.output ?? "")).toContain("URL_NOT_ALLOWED");
          expect(effect.hits).toBe(0);
        },
      );
    } finally {
      await provider.close();
      await effect.close();
    }
  });

  it("still performs an explicitly allowed call and returns the real observation", async () => {
    const effect = await startJsonServer({ value: "ALLOWED_CALL_6604" });
    const provider = await startProvider([
      toolCall(effect.url("/act")),
      JSON.stringify({ reasoning: "Done", finalOutput: "The API answered." }),
    ]);
    const backend = newBackend();
    const { client, agentId } = await createAgent(backend, ALICE, {
      name: "Permitted Caller",
      tools: [{ toolId: "http_api", toolName: "HTTP API" }],
      mode: "read-create",
    });
    await useLiveProvider(client, provider.baseUrl);

    try {
      await withEnv(
        { AGENT_HTTP_ALLOWLIST: "127.0.0.1", AGENT_HTTP_ALLOW_PRIVATE: "1" },
        async () => {
          const result = await client.action(api.runtime.executeAgent, {
            agentId,
            input: "Call the API.",
          });
          expect(result.status).toBe("completed");
          const execution = await client.query(api.executions.get, {
            executionId: result.executionId,
          });
          const observation = execution?.steps.find((s) => s.type === "observation");
          expect(String(observation?.output ?? "")).toContain("ALLOWED_CALL_6604");
          expect(effect.hits).toBe(1);
        },
      );
    } finally {
      await provider.close();
      await effect.close();
    }
  });
});
