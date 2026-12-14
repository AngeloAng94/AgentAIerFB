// ── AgentAIer V1.0 hardening regression suite ────────────────────────────────
//
// Permanent, release-gating tests for the V1.0 work:
//
//   Part 1/2/3 — no anonymous production authentication; the demo experience is
//                a REAL authenticated workspace; the identity/trust boundary
//                rejects unauthenticated, anonymous-account, forged-identity and
//                cross-user access (application, API, scheduler, deployment).
//   Part 6     — LLM base-URL redirect SSRF: a public endpoint answering 307 to
//                a loopback/private/metadata destination can never be followed,
//                and no credential ever reaches the redirect target.
//   Part 8     — Architect feasibility gate: the 7 required classifications are
//                asserted both as pure decisions and through the real actions,
//                including that intent is preserved and never substituted.
//
// Everything here runs against the real Convex functions (`convex-test`) and
// real loopback sockets; nothing is mocked away.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { builtinRegistryEntries } from "../../convex/seed";
import {
  ALICE,
  BOB,
  clearLlmEnv,
  createAgent,
  newBackend,
  specification,
  startProvider,
  startServer,
  withEnv,
  type Backend,
} from "./harness";
import {
  analyzeFeasibility,
  capabilitySnapshotFromTools,
  type CapabilitySnapshot,
  type ToolDescriptor,
} from "./feasibility";
import {
  DEMO_POLICY,
  platformCredentialAllowedForOwner,
  runLimitForOwner,
} from "./demoWorkspace";

/** Read a project source file (used for the boundary guards below). */
function source(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), "utf8");
}

function sourceLines(relative: string, pattern: RegExp): string[] {
  return source(relative)
    .split("\n")
    .filter((line) => pattern.test(line));
}

// ─────────────────────────────────────────────────────────────────────────────
// PART 1 — no anonymous / guest production authentication
// ─────────────────────────────────────────────────────────────────────────────

describe("PART 1 — anonymous/guest authentication is gone from production", () => {
  it("the deployment registers only real providers (password + email-OTP) and NOT the Anonymous one", async () => {
    const authSource = source("../../convex/auth.ts");
    // The provider import and registration are gone (the comment may mention the
    // removal, so the import/registration lines are what is asserted).
    expect(authSource).not.toMatch(/@convex-dev\/auth\/providers\/Anonymous/);
    expect(authSource).not.toMatch(/providers:\s*\[[^\]]*Anonymous/);
    // Normal access is email + password; the OTP provider stays registered as
    // the fallback for identities created before passwords existed.
    expect(authSource).toMatch(/providers:\s*\[[^\]]*passwordProvider/);
    expect(authSource).toMatch(/providers:\s*\[[^\]]*emailOtp/);

    // Behavioral proof from the deployment itself: the sign-in action cannot
    // materialise an anonymous provider, and reports the real available set.
    const backend = newBackend();
    const error = await backend
      .action(api.auth.signIn, { provider: "anonymous" })
      .then(() => null)
      .catch((err: Error) => err);
    expect(error).toBeInstanceOf(Error);
    expect(String(error?.message)).toMatch(/Provider `anonymous` is not configured/);
    // The available set really is the two real providers.
    expect(String(error?.message)).toMatch(/email-otp/);
    expect(String(error?.message)).toMatch(/password/);
  });

  it("no client code can start a guest/anonymous sign-in", async () => {
    const authPage = source("../../pages/Auth.tsx");
    expect(authPage).not.toMatch(/signIn\("anonymous"/);
    expect(authPage).not.toMatch(/Continue as Guest/);
    // The demo entry point exists and is a REAL sign-in instead. Its copy lives
    // in the dictionary (src/lib/i18n.tsx), so the page references the key.
    expect(authPage).toMatch(/t\.landing\.tryDemo/);
    expect(source("../../lib/i18n.tsx")).toMatch(/Try AgentAIer Demo/);

    // The client may only ever drive the providers this deployment registers:
    // email + password for normal access, the one-time code as the fallback.
    const providers = [...authPage.matchAll(/signIn\("([a-z-]+)"/g)].map((match) => match[1]);
    expect(providers.length).toBeGreaterThan(0);
    expect([...new Set(providers)].sort()).toEqual(["email-otp", "password"]);
  });

  it("a session belonging to an ANONYMOUS account row is refused everywhere", async () => {
    const backend = newBackend();
    // A user row minted by the (now removed) guest provider.
    const anonymousId = await backend.run(async (ctx) =>
      ctx.db.insert("users", { isAnonymous: true, name: "Guest" }),
    );
    const guest = backend.withIdentity({ subject: `${anonymousId}|session_guest` });
    const { agentId } = await createAgent(backend, ALICE, {
      name: "Alice's agent",
      tools: [{ toolId: "web_search", toolName: "Web Search" }],
      mode: "read-only",
    });

    // An old anonymous token is treated exactly like "no session at all".
    await expect(guest.query(api.agents.list, {})).rejects.toThrow(/AUTH_REQUIRED/);
    await expect(guest.query(api.demoWorkspace.current, {})).rejects.toThrow(/AUTH_REQUIRED/);
    await expect(guest.mutation(api.demoWorkspace.activate, {})).rejects.toThrow(/AUTH_REQUIRED/);
    await expect(
      guest.mutation(api.agents.create, { ...agentCreateArgs("Guest agent") }),
    ).rejects.toThrow(/AUTH_REQUIRED/);
    await expect(
      guest.action(api.runtime.executeAgent, { agentId, input: "Do something." }),
    ).rejects.toThrow(/AUTH_REQUIRED/);
    await expect(
      guest.action(api.architect.analyzeIntent, { prompt: "Search the news." }),
    ).rejects.toThrow(/AUTH_REQUIRED/);

    // A real (non-anonymous) account is unaffected by that rule.
    const alice = backend.withIdentity(ALICE);
    await expect(alice.query(api.agents.list, {})).resolves.toBeDefined();
  });

  it("an unauthenticated caller reaches no application entry point", async () => {
    const backend = newBackend();
    const { agentId } = await createAgent(backend, ALICE, {
      name: "Alice's agent",
      tools: [{ toolId: "web_search", toolName: "Web Search" }],
      mode: "read-only",
    });

    // Every call is a thunk so a rejection is always awaited (never an
    // unhandled promise rejection while another entry point is being checked).
    const refuses: Array<[string, () => Promise<unknown>]> = [
      ["agents.list", () => backend.query(api.agents.list, {})],
      ["agents.create", () => backend.mutation(api.agents.create, agentCreateArgs("Anonymous"))],
      ["executions.listByUser", () => backend.query(api.executions.listByUser, {})],
      ["runtime.executeAgent", () => backend.action(api.runtime.executeAgent, { agentId, input: "x" })],
      ["schedules.listByUser", () => backend.query(api.schedules.listByUser, {})],
      [
        "schedules.create",
        () =>
          backend.mutation(api.schedules.create, {
            agentId,
            name: "Guest schedule",
            cadence: { kind: "daily", hour: 9, minute: 0 },
            input: "Run",
            mode: "demo",
          }),
      ],
      ["deployments.list", () => backend.query(api.deployments.list, {})],
      [
        "deployments.deploy",
        () => backend.mutation(api.deployments.deploy, { agentId, environment: "production" }),
      ],
      ["tools.list", () => backend.query(api.tools.list, {})],
      ["demoWorkspace.current", () => backend.query(api.demoWorkspace.current, {})],
      ["demoWorkspace.activate", () => backend.mutation(api.demoWorkspace.activate, {})],
      [
        "architect.analyzeIntent",
        () => backend.action(api.architect.analyzeIntent, { prompt: "Research AWS news" }),
      ],
      [
        "architect.generateSpecification",
        () =>
          backend.action(api.architect.generateSpecification, {
            goal: "Research AWS news",
            domain: "Research",
          }),
      ],
    ];
    for (const [name, call] of refuses) {
      await expect(call(), name).rejects.toThrow(/AUTH_REQUIRED/);
    }

    // A read endpoint that answers `null` for "not yours" answers `null` here
    // too: an unauthenticated caller learns nothing about the resource.
    const silent: Array<[string, () => Promise<unknown>]> = [
      ["agents.get", () => backend.query(api.agents.get, { agentId })],
      ["settings.get", () => backend.query(api.settings.get, {})],
      ["users.currentUser", () => backend.query(api.users.currentUser, {})],
    ];
    for (const [name, call] of silent) {
      await expect(call(), name).resolves.toBeNull();
    }
  });

  it("the deployment API rejects unauthenticated requests (and forged keys)", async () => {
    const backend = newBackend();
    const { client: alice, agentId } = await createAgent(backend, ALICE, {
      name: "Exposed deployment",
      tools: [{ toolId: "web_search", toolName: "Web Search" }],
      mode: "read-only",
    });
    const deployment = await alice.mutation(api.deployments.deploy, {
      agentId,
      environment: "production",
    });
    const path = `/v1/deployments/${deployment.deploymentId}/run`;
    const body = JSON.stringify({ input: { message: "Hello" } });

    // No credentials at all: 401 with an explicit code, and no execution.
    const anonymous = await backend.fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    expect(anonymous.status).toBe(401);
    const anonymousBody = (await anonymous.json()) as { error?: { code?: string } };
    expect(anonymousBody.error?.code).toBe("API_KEY_INVALID");

    // A forged bearer token is not an identity either.
    const forged = await backend.fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer not-a-real-key" },
      body,
    });
    expect(forged.status).toBe(401);
    const forgedBody = (await forged.json()) as { error?: { code?: string } };
    expect(forgedBody.error?.code).toBe("API_KEY_INVALID");

    // Nothing was persisted for either attempt: the deployment never ran.
    const executions = await backend.run(async (ctx) => ctx.db.query("executions").collect());
    expect(executions).toHaveLength(0);

    // The only unauthenticated route is the health probe, and it exposes nothing.
    const health = await backend.fetch("/v1/health");
    expect(health.status).toBe(200);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// PART 2/3 — authenticated demo workspace + authoritative trust boundary
// ─────────────────────────────────────────────────────────────────────────────

/** Minimal valid `agents.create` payload (no identity field exists by design). */
function agentCreateArgs(name: string) {
  const spec = specification({
    name,
    tools: [{ toolId: "web_search", toolName: "Web Search" }],
    mode: "read-only",
  });
  return {
    name: spec.name,
    description: spec.description,
    goal: spec.goal,
    role: spec.role,
    instructions: spec.instructions,
    domain: spec.domain,
    specification: spec,
    model: spec.model,
    toolIds: spec.tools.map((tool) => tool.toolId),
    knowledge: [],
    memory: spec.memory,
    workflow: spec.workflow.map((step) => ({
      id: step.id,
      type: step.type,
      name: step.name,
      description: "Step",
      toolId: undefined,
    })),
    triggers: spec.triggers.map((trigger) => ({ type: trigger.type, config: trigger.config })),
    output: spec.output,
    permissions: spec.permissions,
    guardrails: spec.guardrails,
    approvalRules: spec.approvalRules,
    status: "draft" as const,
  };
}

describe("PART 2 — the demo experience is a real authenticated workspace", () => {
  it("activation is one owner-scoped, idempotent demo workspace (no new identity, no shared login)", async () => {
    const backend = newBackend();
    const alice = backend.withIdentity(ALICE);

    expect(await alice.query(api.demoWorkspace.current, {})).toBeNull();

    const first = await alice.mutation(api.demoWorkspace.activate, {});
    const second = await alice.mutation(api.demoWorkspace.activate, {});
    const third = await alice.mutation(api.demoWorkspace.activate, {});

    // Idempotent: repeating "try the demo" cannot mint fresh accounts/quotas.
    expect(second.activatedAt).toBe(first.activatedAt);
    expect(third.activatedAt).toBe(first.activatedAt);

    // Owner-scoped profile: real identity, isolated data, Demo execution mode,
    // stricter quota, no administrative privileges, no platform credential.
    expect(first.executionMode).toBe("demo");
    expect(first.scope).toBe("owner");
    expect(first.policy.admin).toBe(false);
    expect(first.policy.isolatedWorkspace).toBe(true);
    expect(first.policy.executionMode).toBe("demo");
    expect(first.policy.runLimitPerHour).toBe(DEMO_POLICY.runLimitPerHour);
    expect(first.policy.runLimitPerHour).toBeLessThanOrEqual(DEMO_POLICY.runLimitPerHour);
    expect(platformCredentialAllowedForOwner({ isDemoAccount: true })).toBe(false);
    expect(platformCredentialAllowedForOwner({ isDemoAccount: false })).toBe(true);

    const rows = await backend.run(async (ctx) => ctx.db.query("demoWorkspaces").collect());
    expect(rows).toHaveLength(1);
    expect(rows[0].userId).toBe("user_alice");
    expect(rows[0].admin).toBe(false);

    // The demo workspace is the AUTHENTICATED user's own workspace: another user
    // neither sees it nor can it be created for them from outside.
    const bob = backend.withIdentity(BOB);
    expect(await bob.query(api.demoWorkspace.current, {})).toBeNull();
    await bob.mutation(api.demoWorkspace.activate, {});
    const bobRows = await backend.run(async (ctx) => ctx.db.query("demoWorkspaces").collect());
    expect(bobRows.map((row) => row.userId).sort()).toEqual(["user_alice", "user_bob"]);
  });

  it("a first-time demo workspace starts in Demo execution mode", async () => {
    const backend = newBackend();
    const alice = backend.withIdentity(ALICE);
    await alice.mutation(api.demoWorkspace.activate, {});

    const settings = await backend.run(async (ctx) => ctx.db.query("settings").collect());
    expect(settings).toHaveLength(1);
    expect(settings[0].userId).toBe("user_alice");
    expect(settings[0].llmMode).toBe("demo");
  });

  it("demo quotas are stricter than the standard per-account quota and are enforced", async () => {
    const restore = clearLlmEnv();
    try {
      const backend = newBackend();
      const { agentId } = await createAgent(backend, ALICE, {
        name: "Quota probe",
        tools: [],
        mode: "read-only",
      });
      const alice = backend.withIdentity(ALICE);
      await alice.mutation(api.demoWorkspace.activate, {});

      // Exhaust the DEMO allowance for this owner without running 20 executions:
      // the counter is the same key the runtime consumes.
      const windowStart = Math.floor(Date.now() / 3_600_000) * 3_600_000;
      await backend.run(async (ctx) => {
        await ctx.db.insert("rateLimitCounters", {
          key: "runs-hourly:user_alice",
          windowStart,
          count: DEMO_POLICY.runLimitPerHour,
          updatedAt: Date.now(),
        });
      });

      await expect(
        alice.action(api.runtime.executeAgent, { agentId, input: "One more run." }),
      ).rejects.toThrow(/RATE_LIMIT_EXCEEDED/);

      // Control: the SAME counter value is far below the standard account limit,
      // so the refusal is the demo policy and not a general outage.
      const bob = backend.withIdentity(BOB);
      const { agentId: bobAgentId } = await createAgent(backend, BOB, {
        name: "Standard account",
        tools: [],
        mode: "read-only",
      });
      await backend.run(async (ctx) => {
        await ctx.db.insert("rateLimitCounters", {
          key: "runs-hourly:user_bob",
          windowStart,
          count: DEMO_POLICY.runLimitPerHour,
          updatedAt: Date.now(),
        });
      });
      const standardRun = await bob.action(api.runtime.executeAgent, {
        agentId: bobAgentId,
        input: "Standard run.",
      });
      expect(standardRun.status).toBe("completed");

      // The policy itself is the single source of truth for the numbers.
      expect(runLimitForOwner({ isDemoAccount: true, standardLimit: 600 })).toBe(
        DEMO_POLICY.runLimitPerHour,
      );
      expect(runLimitForOwner({ isDemoAccount: false, standardLimit: 600 })).toBe(600);
    } finally {
      restore();
    }
  });

  it("a demo workspace never spends the deployment's platform LLM credential", async () => {
    const provider = await startProvider(["ok"]);
    const restore = clearLlmEnv();
    try {
      await withEnv(
        {
          LLM_API_KEY: "sk-platform-secret-value",
          LLM_API_URL: provider.baseUrl,
          AGENT_LLM_ALLOW_PRIVATE: "1",
        },
        async () => {
          const backend = newBackend();
          const alice = backend.withIdentity(ALICE);
          await alice.mutation(api.demoWorkspace.activate, {});

          // The demo owner deliberately selects Live mode: the platform key is
          // still withheld, and the provider is never even contacted.
          const demoTest = await alice.action(api.settings.testConnectionAction, {
            llmProvider: "openai-compatible",
            llmModel: "gpt-4o-mini",
            llmMode: "live",
          });
          expect(demoTest.ok).toBe(false);
          expect(demoTest.code).toBe("LLM_CREDENTIAL_BLOCKED");
          expect(provider.requests).toHaveLength(0);

          // Control: a non-demo owner reaches the operator's own endpoint with
          // the platform credential — the existing isolation rule is intact.
          const bob = backend.withIdentity(BOB);
          const standardTest = await bob.action(api.settings.testConnectionAction, {
            llmProvider: "openai-compatible",
            llmModel: "gpt-4o-mini",
            llmMode: "live",
          });
          expect(standardTest.ok).toBe(true);
          expect(provider.requests[provider.requests.length - 1]?.authorization).toBe(
            "Bearer sk-platform-secret-value",
          );
        },
      );
    } finally {
      restore();
      await provider.close();
    }
  });

  it("execution mode stays what the run started with (Demo never silently becomes Live)", async () => {
    const provider = await startProvider(["ok"]);
    const restore = clearLlmEnv();
    try {
      await withEnv(
        { LLM_API_KEY: "sk-platform-secret-value", LLM_API_URL: provider.baseUrl, AGENT_LLM_ALLOW_PRIVATE: "1" },
        async () => {
          const backend = newBackend();
          const { agentId } = await createAgent(backend, ALICE, {
            name: "Mode pinning probe",
            tools: [],
            mode: "read-only",
          });
          const alice = backend.withIdentity(ALICE);
          // A real, authenticated demo workspace (Demo execution mode).
          await alice.mutation(api.demoWorkspace.activate, {});

          // The demo workspace runs in Demo Mode…
          const run = await alice.action(api.runtime.executeAgent, { agentId, input: "Demo run." });
          expect(run.status).toBe("completed");
          const execution = await alice.query(api.executions.get, {
            executionId: run.executionId as Id<"executions">,
          });
          expect(execution?.mode).toBe("demo");
          // …and the run used no provider request at all.
          expect(provider.requests).toHaveLength(0);
        },
      );
    } finally {
      restore();
      await provider.close();
    }
  });
});

describe("PART 3 — authoritative identity and cross-user authorization", () => {
  it("no public function accepts an identity field, and ownership always comes from the session", async () => {
    // The create contract has no identity parameter at all.
    const createArgs = source("../../convex/agents.ts").split("export const create = mutation({")[1];
    expect(createArgs.slice(0, 1200)).not.toMatch(/userId|ownerId/);

    const backend = newBackend();
    const alice = backend.withIdentity(ALICE);
    const args = agentCreateArgs("Owned By Session");

    // A forged identity pushed through the wire is rejected before the handler.
    await expect(
      alice.mutation(api.agents.create, { ...args, userId: "user_bob", ownerId: "user_bob" } as never),
    ).rejects.toThrow();

    const agentId = await alice.mutation(api.agents.create, args);
    const agent = await alice.query(api.agents.get, { agentId });
    expect(agent?.userId).toBe("user_alice");

    // The public (non-internal) identity reads are server-resolved only: every
    // `args.userId` in the backend belongs to an `internal*` entry point.
    const publicIdentityReads = [
      ...sourceLines("../../convex/agents.ts", /args\.userId/),
      ...sourceLines("../../convex/schedules.ts", /args\.userId/),
    ].filter((line) => !/internal(Query|Mutation)|createForOwner|scheduleIsDue|item\.userId|ScheduleFire/.test(line));
    for (const line of publicIdentityReads) {
      // Only the internal owner-scoped bridges may take an owner id from a
      // caller; those are reachable only through `internal.*`.
      expect(line).not.toMatch(/export const (create|get|list|remove|update)/);
    }
  });

  it("cross-user agent, execution, deployment and schedule access is denied", async () => {
    const restore = clearLlmEnv();
    try {
      const backend = newBackend();
      const { client: alice, agentId } = await createAgent(backend, ALICE, {
        name: "Alice's scheduled agent",
        tools: [{ toolId: "web_search", toolName: "Web Search" }],
        mode: "read-only",
      });

      const deployment = await alice.mutation(api.deployments.deploy, {
        agentId,
        environment: "production",
      });
      const schedule = await alice.mutation(api.schedules.create, {
        agentId,
        name: "Morning check",
        cadence: { kind: "daily", hour: 9, minute: 0 },
        input: "Run the morning check.",
        mode: "demo",
      });
      const run = await alice.action(api.runtime.executeAgent, { agentId, input: "First run." });
      const executionId = run.executionId as Id<"executions">;

      const bob = backend.withIdentity(BOB);
      // Reads answer exactly like a missing resource (no existence leak)…
      expect(await bob.query(api.agents.get, { agentId })).toBeNull();
      expect(await bob.query(api.executions.get, { executionId })).toBeNull();
      expect(await bob.query(api.deployments.get, { deploymentId: deployment.deploymentId })).toBeNull();
      expect(await bob.query(api.schedules.get, { scheduleId: schedule.scheduleId })).toBeNull();
      expect(await bob.query(api.executions.listByUser, {})).toHaveLength(0);
      expect(await bob.query(api.schedules.listByUser, {})).toHaveLength(0);
      expect(await bob.query(api.deployments.list, {})).toHaveLength(0);

      // …writes are refused outright.
      await expect(
        bob.mutation(api.agents.updateWithVersion, { agentId, specification: { name: "pwned" } }),
      ).rejects.toThrow(/NOT_FOUND/);
      await expect(
        bob.action(api.runtime.executeAgent, { agentId, input: "Impersonate Alice." }),
      ).rejects.toThrow(/NOT_FOUND|VERSION_NOT_FOUND/);
      await expect(bob.mutation(api.schedules.remove, { scheduleId: schedule.scheduleId })).rejects.toThrow(
        /NOT_FOUND/,
      );
      await expect(bob.mutation(api.schedules.setEnabled, { scheduleId: schedule.scheduleId, enabled: false })).rejects.toThrow(
        /NOT_FOUND/,
      );
      await expect(
        bob.mutation(api.deployments.disable, { deploymentId: deployment.deploymentId }),
      ).rejects.toThrow(/NOT_FOUND/);
      await expect(bob.mutation(api.deployments.remove, { deploymentId: deployment.deploymentId })).rejects.toThrow(
        /NOT_FOUND/,
      );

      // The owner keeps full access to their own resources.
      expect(await alice.query(api.schedules.get, { scheduleId: schedule.scheduleId })).not.toBeNull();
      expect(await alice.query(api.deployments.get, { deploymentId: deployment.deploymentId })).not.toBeNull();
      expect(await alice.query(api.executions.get, { executionId })).not.toBeNull();
    } finally {
      restore();
    }
  });

  it("the trust boundary is documented and the provider setup is the authoritative issuer", async () => {
    const authConfig = source("../../convex/auth.config.ts");
    // The deployment self-issues its own tokens (OIDC discovery on the site URL)
    // and accepts federated tokens only from the pinned issuer + application id.
    expect(authConfig).toMatch(/domain: process\.env\.CONVEX_SITE_URL/);
    expect(authConfig).toMatch(/applicationID: "convex"/);
    expect(authConfig).toMatch(/type: "customJwt"/);
    expect(authConfig).toMatch(/algorithm: "RS256"/);

    const readme = source("../../../README.md");
    expect(readme).toMatch(/Authentication model/i);
    expect(readme).toMatch(/trust boundary/i);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// PART 6 — LLM base-URL redirect SSRF
// ─────────────────────────────────────────────────────────────────────────────

describe("PART 6 — the LLM path never follows a redirect, so it can never be aimed inward", () => {
  /** A provider that answers 307 to `location`. */
  async function redirectingProvider(location: string) {
    return await startServer((_req, res) => {
      res.statusCode = 307;
      res.setHeader("location", location);
      res.end("");
    });
  }

  /** Call the real LLM path (owner-scoped connection test) against `baseUrl`. */
  async function probe(backend: Backend, baseUrl: string, apiKey = "sk-user-owned-probe") {
    const alice = backend.withIdentity(ALICE);
    return await alice.action(api.settings.testConnectionAction, {
      llmProvider: "openai-compatible",
      llmBaseUrl: baseUrl,
      llmModel: "gpt-4o-mini",
      llmApiKey: apiKey,
      llmMode: "live",
    });
  }

  it("307 → loopback is refused, and the internal service is never reached", async () => {
    const internal = await startServer((_req, res) => {
      res.statusCode = 200;
      res.end("internal-only payload");
    });
    const provider = await redirectingProvider(internal.url("/steal"));
    const restore = clearLlmEnv();
    try {
      // `AGENT_LLM_ALLOW_PRIVATE=1` is exactly the configuration where a
      // "validate the first hop only" design WOULD have followed the redirect
      // into the internal service: the base URL itself is a loopback endpoint.
      await withEnv({ AGENT_LLM_ALLOW_PRIVATE: "1" }, async () => {
        const backend = newBackend();
        const result = await probe(backend, provider.url("/v1"));

        expect(result.ok).toBe(false);
        expect(result.code).toBe("LLM_REDIRECT_BLOCKED");
        // The configured endpoint was contacted once…
        expect(provider.hits).toBe(1);
        expect(provider.requests[0]?.headers.authorization).toBe("Bearer sk-user-owned-probe");
        // …and the redirect destination was never touched, with no credential.
        expect(internal.hits).toBe(0);
        expect(internal.requests).toHaveLength(0);
      });
    } finally {
      restore();
      await provider.close();
      await internal.close();
    }
  });

  it("refuses redirects to metadata, private IPv4, IPv6 loopback, link-local and other hosts", async () => {
    const internal = await startServer((_req, res) => {
      res.statusCode = 200;
      res.end("internal");
    });
    const targets: Array<[string, string]> = [
      ["cloud metadata", "http://169.254.169.254/latest/meta-data/"],
      ["RFC1918 private", "http://10.0.0.5/admin"],
      ["IPv6 loopback", "http://[::1]:8080/steal"],
      ["link-local", "http://169.254.20.20/token"],
      ["a different public host", "https://attacker.example.test/collect"],
      ["loopback with port", internal.url("/steal")],
    ];

    const restore = clearLlmEnv();
    try {
      await withEnv({ AGENT_LLM_ALLOW_PRIVATE: "1" }, async () => {
        for (const [label, location] of targets) {
          const provider = await redirectingProvider(location);
          try {
            const backend = newBackend();
            const result = await probe(backend, provider.url("/v1"));
            expect(result.ok, label).toBe(false);
            expect(result.code, label).toBe("LLM_REDIRECT_BLOCKED");
            // The credential was sent to the configured endpoint and nowhere else.
            expect(provider.requests[0]?.headers.authorization, label).toBe(
              "Bearer sk-user-owned-probe",
            );
            expect(internal.hits, label).toBe(0);
          } finally {
            await provider.close();
          }
        }
      });
    } finally {
      restore();
      await internal.close();
    }
  });

  it("a private/loopback provider endpoint is refused outright when the deployment does not allow it", async () => {
    const provider = await redirectingProvider("http://127.0.0.1:1/steal");
    const restore = clearLlmEnv();
    try {
      await withEnv({ AGENT_LLM_ALLOW_PRIVATE: undefined }, async () => {
        const backend = newBackend();
        const result = await probe(backend, provider.url("/v1"));
        expect(result.ok).toBe(false);
        // Deny-by-default: the socket is never opened at all.
        expect(provider.hits).toBe(0);
        expect(String(result.code)).toMatch(/^LLM_BASE_URL_/);
      });
    } finally {
      restore();
      await provider.close();
    }
  });

  it("the provider request goes through the guarded primitive (no bare fetch, no redirects)", async () => {
    const llmSource = source("../../convex/llm.ts");
    // The hardened outbound primitive is reused instead of `fetch`, and the
    // redirect budget is zero for a credentialed provider request.
    expect(llmSource).toMatch(/guardedHttpRequest\(/);
    expect(llmSource).not.toMatch(/await fetch\(/);
    expect(llmSource).toMatch(/maxRedirects:\s*0/);
    expect(llmSource).toMatch(/LLM_REDIRECT_BLOCKED/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// PART 8 — Architect feasibility (regression tests 1–7)
// ─────────────────────────────────────────────────────────────────────────────

describe("PART 8 — Architect feasibility gate", () => {
  // The capability snapshot is derived from the REAL seeded registry, so the
  // pure decisions and the deployment cannot disagree.
  const tools: ToolDescriptor[] = builtinRegistryEntries().map((entry) => ({
    name: entry.name,
    description: entry.description,
    category: entry.category,
    executor: entry.executor,
    executable: entry.executable,
    requiresConfiguration: entry.requiresConfiguration,
  }));
  const capabilities: CapabilitySnapshot = capabilitySnapshotFromTools(tools);

  it("describes the actual deployment (and has no database/local capability)", () => {
    expect(capabilities.webResearch).toBe(true);
    expect(capabilities.httpApi).toBe(true);
    expect(capabilities.scheduler).toBe(true);
    // Honest baseline: this deployment has no database connector and no local
    // runtime, which is exactly why the gate below classifies as it does. Adding
    // a real connector flips the classification automatically.
    expect(capabilities.database).toBe(false);
    expect(capabilities.localRuntime).toBe(false);
    expect(capabilities.physicalWorld).toBe(false);
  });

  it("TEST 1 — physical world → NOT_AN_AGENT_TASK (never a generic web-search agent)", () => {
    const result = analyzeFeasibility("Cook pasta and bring it to my table.", capabilities);
    expect(result.classification).toBe("NOT_AN_AGENT_TASK");
    expect(result.executable).toBe(false);
    expect(result.intent.kind).toBe("physical_world");
    expect(result.missingCapabilities).toContain("physical_world");
    expect(result.substitutedCapabilities).toEqual([]);
    expect(result.reason).toMatch(/physical/i);
  });

  it("TEST 2 — local Windows machine → REQUIRES_CAPABILITY", () => {
    const result = analyzeFeasibility(
      "Enter my PC and inspect the Windows Registry.",
      capabilities,
    );
    expect(result.classification).toBe("REQUIRES_CAPABILITY");
    expect(result.intent.kind).toBe("local_system_action");
    expect(result.missingCapabilities).toContain("local_runtime");
    expect(result.reason).toMatch(/local|machine/i);
  });

  it("TEST 3 — information task → EXECUTABLE", () => {
    const result = analyzeFeasibility("Tell me how to cook pasta with tomato sauce.", capabilities);
    expect(result.classification).toBe("EXECUTABLE");
    expect(result.executable).toBe(true);
    expect(result.intent.kind).toBe("information");
    expect(result.missingCapabilities).toEqual([]);
  });

  it("TEST 4 — web research → EXECUTABLE", () => {
    const result = analyzeFeasibility(
      "Search AWS news every morning and summarize it.",
      capabilities,
    );
    expect(result.classification).toBe("EXECUTABLE");
    expect(result.requiredCapabilities.length).toBeGreaterThan(0);
    expect(result.missingCapabilities).toEqual([]);
  });

  it("TEST 5 — missing database configuration → REQUIRES_CONFIGURATION (not a substitution)", () => {
    const result = analyzeFeasibility(
      "Check my database every morning and alert me if there are new critical records.",
      capabilities,
    );
    expect(result.classification).toBe("REQUIRES_CONFIGURATION");
    expect(result.missingCapabilities).toContain("database");
    // Web research / HTTP are available in this deployment and are deliberately
    // NOT offered as a replacement for the database the user asked for.
    expect(result.requiredCapabilities).toContain("database");
    expect(result.requiredCapabilities).not.toContain("web_research");
    expect(result.substitutedCapabilities).toEqual([]);
    expect(result.nextStep).toBeTruthy();
  });

  it("TEST 6 — intent preservation for every unsupported request", () => {
    const unsupported: Array<[string, string]> = [
      ["Cook pasta and bring it to my table.", "NOT_AN_AGENT_TASK"],
      ["Deliver this package to my office.", "NOT_AN_AGENT_TASK"],
      ["Enter my PC and inspect the Windows Registry.", "REQUIRES_CAPABILITY"],
      ["Read my local files and delete the duplicates.", "REQUIRES_CAPABILITY"],
      ["Check my database every morning.", "REQUIRES_CONFIGURATION"],
      ["Send an email to my team with the summary.", "REQUIRES_CONFIGURATION"],
    ];
    for (const [request, expected] of unsupported) {
      const result = analyzeFeasibility(request, capabilities);
      expect(result.classification, request).toBe(expected);
      // The request is carried through verbatim and nothing replaces it.
      expect(result.request, request).toBe(request);
      expect(result.intentPreserved, request).toBe(true);
      expect(result.substitutedCapabilities, request).toEqual([]);
      expect(result.intent.kind, request).not.toBe("digital_action");
    }
  });

  it("TEST 7 — coding/instructions vs acting on a local machine", () => {
    const script =
      "Write a PowerShell script that checks the Windows Registry.";
    const action = "Check the Windows Registry on my PC.";

    expect(analyzeFeasibility(script, capabilities).classification).toBe("EXECUTABLE");
    expect(analyzeFeasibility(script, capabilities).intent.kind).toBe("code_generation");
    expect(analyzeFeasibility(action, capabilities).classification).toBe("REQUIRES_CAPABILITY");
    expect(analyzeFeasibility(action, capabilities).intent.kind).toBe("local_system_action");
    expect(analyzeFeasibility(script, capabilities).classification).not.toBe(
      analyzeFeasibility(action, capabilities).classification,
    );
  });

  describe("through the real Architect actions", () => {
    const physical = "Cook pasta and bring it to my table.";
    const information = "Tell me how to cook pasta with tomato sauce.";
    const research = "Search AWS news every morning and summarize it.";
    const database =
      "Check my database every morning and alert me if there are new critical records.";

    it("refuses a physical request: structured result, and NO specification", async () => {
      const restore = clearLlmEnv();
      try {
        const backend = newBackend();
        const alice = backend.withIdentity(ALICE);

        const analysis = await alice.action(api.architect.analyzeIntent, { prompt: physical });
        expect(analysis.classification).toBe("NOT_AN_AGENT_TASK");
        expect(analysis.feasibility.executable).toBe(false);
        expect(analysis.feasibility.request).toBe(physical);
        expect(analysis.feasibility.missingCapabilities).toContain("physical_world");
        expect((analysis.analysis as { requiredTools: string[] }).requiredTools).toEqual([]);

        const generated = await alice.action(api.architect.generateSpecification, {
          goal: physical,
          domain: "General",
          request: physical,
        });
        expect(generated.classification).toBe("NOT_AN_AGENT_TASK");
        expect(generated.specification).toBeNull();
      } finally {
        restore();
      }
    });

    it("keeps an information task EXECUTABLE and generates a specification", async () => {
      const restore = clearLlmEnv();
      try {
        const backend = newBackend();
        const alice = backend.withIdentity(ALICE);

        const analysis = await alice.action(api.architect.analyzeIntent, { prompt: information });
        expect(analysis.classification).toBe("EXECUTABLE");
        expect(analysis.feasibility.executable).toBe(true);

        const generated = await alice.action(api.architect.generateSpecification, {
          goal: information,
          domain: "Cooking",
          request: information,
        });
        expect(generated.classification).toBe("EXECUTABLE");
        expect(generated.specification?.name).toBeTruthy();
      } finally {
        restore();
      }
    });

    it("keeps a scheduled web-research task EXECUTABLE", async () => {
      const restore = clearLlmEnv();
      try {
        const backend = newBackend();
        const alice = backend.withIdentity(ALICE);

        const generated = await alice.action(api.architect.generateSpecification, {
          goal: research,
          domain: "Research",
          request: research,
        });
        expect(generated.classification).toBe("EXECUTABLE");
        expect(generated.specification?.name).toBeTruthy();
      } finally {
        restore();
      }
    });

    it("reports the missing database capability without substituting web search", async () => {
      const restore = clearLlmEnv();
      try {
        const backend = newBackend();
        const alice = backend.withIdentity(ALICE);

        const analysis = await alice.action(api.architect.analyzeIntent, { prompt: database });
        expect(analysis.classification).toBe("REQUIRES_CONFIGURATION");
        expect(analysis.feasibility.missingCapabilities).toContain("database");
        const reported = analysis.analysis as {
          requiredCapabilities: string[];
          requiredTools: string[];
          nextStep: string | null;
          reason: string;
        };
        // Intent preservation, observable in the payload the UI renders: the
        // database is still the requirement, web research was NOT offered as a
        // replacement for it, and no tool was invented.
        expect(reported.requiredCapabilities).toContain("database");
        expect(reported.requiredCapabilities).not.toContain("web_research");
        expect(reported.requiredTools).toEqual([]);
        expect(reported.reason).toMatch(/database/i);
        expect(reported.nextStep).toBeTruthy();

        const generated = await alice.action(api.architect.generateSpecification, {
          goal: database,
          domain: "Operations",
          request: database,
        });
        expect(generated.classification).toBe("REQUIRES_CONFIGURATION");
        expect(generated.specification).toBeNull();
      } finally {
        restore();
      }
    });
  });
});
