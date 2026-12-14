/// <reference types="vite/client" />

/**
 * AgentAIer — FUNCTIONAL HARDENING regression suite (TASK B, part 3).
 *
 * The UI-facing half of the hardening:
 *
 *   • FSA-05 — route guards: a malformed id is rejected before it reaches a
 *              Convex validator, and every controlled state is distinguishable
 *   • FSA-06 — the tool registry is a CATALOG, not an editor: there is no
 *              configuration mutation, and the offered remedy (edit the agent's
 *              specification) really makes a blocked agent runnable
 *   • FSA-08 — "Validate" runs the REAL pipeline and only a real success allows
 *              the agent to become ready
 *   • FSA-09 — the destructive backend handlers return results / refuse foreign
 *              ids (the shared safe-action wrapper around them is browser-only)
 *   • FSA-11 — the UI cadence choices are DERIVED from the policy the backend
 *              enforces, so the UI can never offer a cadence the server refuses
 */

import { describe, expect, it } from "vitest";
import { api } from "../../convex/_generated/api";
import * as toolsModule from "../../convex/tools";
import { parseCadence } from "../../convex/schedules";
import {
  AGENT_STATUSES,
  canMarkDeployed,
  isAgentStatus,
  validationAllowsReady,
  type ValidationOutcomeLike,
} from "./agentStatus";
import { agentRouteErrorMessage, classifyAgentRouteError, isAgentIdLike } from "./agentRoute";
import { actionForCode } from "./errors";
import { ALICE, BOB, createAgent, newBackend } from "./harness";
import {
  SCHEDULE_MIN_CADENCE_MINUTES,
  SCHEDULE_SWEEP_INTERVAL_MINUTES,
  cadenceAllowed,
  cadenceRefusalMessage,
  minCadenceMinutes,
  supportedCadenceOptions,
} from "./schedulerPolicy";

// ─────────────────────────────────────────────────────────────────────────────
// FSA-05 — deleted / invalid agent routes
// ─────────────────────────────────────────────────────────────────────────────
describe("FSA-05 — agent route guards", () => {
  it("accepts a real Convex id shape and rejects everything else", () => {
    expect(isAgentIdLike("j57abc123def456ghi789jkl012mnopq")).toBe(true);
    expect(isAgentIdLike("00000000000000000000000000000000")).toBe(true);

    for (const bad of [
      undefined,
      null,
      "",
      "abc",
      "j57abc123def456ghi789jkl012mnop", // 31 chars
      "j57abc123def456ghi789jkl012mnopqr", // 33 chars
      "J57ABC123DEF456GHI789JKL012MNOPQ", // uppercase
      "j57abc-123def-456ghi-789jkl012mnop", // separators
      "../agent/../../etc/passwd",
      "<script>alert(1)</script>",
    ]) {
      expect(isAgentIdLike(bad)).toBe(false);
    }
  });

  it("distinguishes NOT_FOUND / VALIDATION / AUTH / server errors", () => {
    expect(classifyAgentRouteError("NOT_FOUND:Agent not found.")).toBe("NOT_FOUND");
    expect(classifyAgentRouteError("VERSION_NOT_FOUND:Agent version 9 not found.")).toBe(
      "NOT_FOUND",
    );
    expect(
      classifyAgentRouteError(
        "ArgumentValidationError: Value for agentId is not a valid ID for table agents",
      ),
    ).toBe("VALIDATION_ERROR");
    expect(classifyAgentRouteError("AUTH_REQUIRED:Sign in to continue.")).toBe(
      "AUTHORIZATION_ERROR",
    );
    // A real server error is NEVER hidden — it is reported as such, with detail.
    expect(classifyAgentRouteError("Uncaught Error: database unavailable")).toBe("SERVER_ERROR");

    for (const kind of [
      "NOT_FOUND",
      "VALIDATION_ERROR",
      "AUTHORIZATION_ERROR",
      "SERVER_ERROR",
    ] as const) {
      const { title, description } = agentRouteErrorMessage(kind);
      expect(title.length).toBeGreaterThan(0);
      expect(description.length).toBeGreaterThan(0);
    }
    expect(agentRouteErrorMessage("NOT_FOUND").title).toBe("Agent not found");
  });

  it("agents.get answers null (never throws) for a deleted agent → controlled state", async () => {
    const backend = newBackend();
    const alice = backend.withIdentity(ALICE);
    const { agentId } = await createAgent(backend, ALICE, {
      name: "Route Guard",
      tools: [],
      mode: "read-only",
    });

    expect(await alice.query(api.agents.get, { agentId })).not.toBeNull();
    await alice.mutation(api.agents.remove, { agentId });
    // Stable null, so the route renders AgentNotFound instead of the error boundary.
    expect(await alice.query(api.agents.get, { agentId })).toBeNull();

    // A malformed id is rejected by the argument validator: that is exactly why
    // the route must classify it BEFORE issuing the query (the isAgentIdLike guard).
    await expect(
      alice.query(api.agents.get, { agentId: "not-an-agent-id" as never }),
    ).rejects.toThrow(/validat/i);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// FSA-06 — "configure tools" dead end
// ─────────────────────────────────────────────────────────────────────────────
describe("FSA-06 — the registry is a catalog, not an editor", () => {
  it("exposes no configuration mutation at all", () => {
    const exported = Object.values(toolsModule) as unknown as Array<Record<string, unknown>>;
    expect(exported.length).toBeGreaterThan(0);
    // Every export is a read (query / internalQuery). There is no mutation, so
    // promising "configure tools here" would be a lie.
    expect(exported.some((fn) => fn.isMutation === true)).toBe(false);
    expect(exported.some((fn) => fn.isAction === true)).toBe(false);
  });

  it("maps the tool readiness codes to the specification remedy", () => {
    // The engine's remedy hint for an unavailable tool is not a settings screen;
    // the UI renders that hint as "open the agent specification", never a
    // configuration page that does not exist.
    for (const code of [
      "TOOL_NOT_FOUND",
      "TOOL_NOT_ENABLED",
      "TOOL_NOT_CONFIGURED",
      "TOOL_NOT_AUTHORIZED",
      "TOOL_NOT_EXECUTABLE",
    ] as const) {
      expect(actionForCode(code)).toBe("configure-tool");
    }
  });

  it("removing the unavailable tool from the specification makes the agent runnable", async () => {
    const backend = newBackend();
    const alice = backend.withIdentity(ALICE);
    const { agentId } = await createAgent(backend, ALICE, {
      name: "Blocked Agent",
      tools: [{ toolId: "totally_unavailable_tool", toolName: "Unavailable" }],
      mode: "read-only",
    });

    const blocked = await alice.query(api.preflight.check, { agentId });
    expect(blocked?.ok).toBe(false);
    expect(blocked?.errorCode).toBe("TOOL_NOT_FOUND");
    expect(blocked!.requiredTools.some((t) => t.status !== "ready")).toBe(true);

    // The remedy the UI offers (edit the specification, remove/replace the tool)
    // really works — this is the whole point of the truthful copy.
    const spec = (await alice.query(api.agents.get, { agentId }))!.specification as Record<
      string,
      unknown
    >;
    await alice.mutation(api.agents.updateWithVersion, {
      agentId,
      specification: { ...spec, tools: [] },
      note: "Removed the unavailable tool",
    });

    const ready = await alice.query(api.preflight.check, { agentId });
    expect(ready?.ok).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// FSA-08 — status integrity helpers + the real validation pipeline
// ─────────────────────────────────────────────────────────────────────────────
describe("FSA-08 — status union and real validation", () => {
  it("only the legitimate status union is accepted by the helpers", () => {
    for (const status of AGENT_STATUSES) expect(isAgentStatus(status)).toBe(true);
    for (const bad of ["banana", "", "DEPLOYED", "live", "ready", "done", null, 42]) {
      expect(isAgentStatus(bad)).toBe(false);
    }
  });

  it('"Ready" is only ever derived from a REAL successful validation', () => {
    expect(validationAllowsReady(null)).toBe(false);
    expect(validationAllowsReady({ ok: false, validation: { valid: true } })).toBe(false);
    expect(validationAllowsReady({ ok: true, validation: { valid: false } })).toBe(false);
    expect(validationAllowsReady({ ok: true, validation: { valid: true }, errors: ["boom"] })).toBe(
      false,
    );
    expect(
      validationAllowsReady({
        ok: true,
        validation: { valid: true, errors: [{ code: "X" } as never] },
      }),
    ).toBe(false);
    expect(validationAllowsReady({ ok: true, validation: { valid: true }, errors: [] })).toBe(true);
  });

  it("Live can only be claimed with an active deployment", () => {
    expect(canMarkDeployed(0)).toBe(false);
    expect(canMarkDeployed(1)).toBe(true);
    expect(canMarkDeployed(3)).toBe(true);
  });

  it("validateAndCompile really runs the pipeline and reports the outcome", async () => {
    const backend = newBackend();
    const alice = backend.withIdentity(ALICE);
    const { agentId } = await createAgent(backend, ALICE, {
      name: "Validate Me",
      tools: [],
      mode: "read-only",
      instructions: "Answer the question.",
    });
    const spec = (await alice.query(api.agents.get, { agentId }))!.specification;

    const good = (await alice.action(api.architect.validateAndCompile, {
      specification: spec,
    })) as unknown as ValidationOutcomeLike;
    expect(validationAllowsReady(good)).toBe(true);

    // An agent that needs a tool the registry does not have FAILS validation:
    // the UI must not flip it to "validated".
    const broken = {
      ...(spec as Record<string, unknown>),
      tools: [{ toolId: "totally_unavailable_tool", toolName: "Unavailable", enabled: true }],
    };
    const bad = (await alice.action(api.architect.validateAndCompile, {
      specification: broken,
    })) as unknown as ValidationOutcomeLike;
    expect(validationAllowsReady(bad)).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// FSA-09 — destructive handlers return a result and refuse foreign rows
// ─────────────────────────────────────────────────────────────────────────────
describe("FSA-09 — destructive backend handlers are observable", () => {
  it("schedule enable/disable/delete return a result and refuse foreign ids", async () => {
    const backend = newBackend();
    const alice = backend.withIdentity(ALICE);
    const bob = backend.withIdentity(BOB);
    const { agentId } = await createAgent(backend, ALICE, {
      name: "Schedule Ops",
      tools: [],
      mode: "read-only",
    });
    const created = await alice.mutation(api.schedules.create, {
      agentId,
      name: "Ops",
      cadence: { kind: "minutes", every: 15 },
      input: "tick",
      mode: "demo",
    });

    await expect(
      bob.mutation(api.schedules.setEnabled, { scheduleId: created.scheduleId, enabled: false }),
    ).rejects.toThrow(/NOT_FOUND/);
    await expect(
      bob.mutation(api.schedules.remove, { scheduleId: created.scheduleId }),
    ).rejects.toThrow(/NOT_FOUND/);

    expect(
      await alice.mutation(api.schedules.setEnabled, {
        scheduleId: created.scheduleId,
        enabled: false,
      }),
    ).toEqual({ enabled: false });
    expect(await alice.mutation(api.schedules.remove, { scheduleId: created.scheduleId })).toEqual({
      deleted: true,
    });
  });

  it("API key revoke returns a result and refuses a foreign key", async () => {
    const backend = newBackend();
    const alice = backend.withIdentity(ALICE);
    const bob = backend.withIdentity(BOB);
    const { agentId } = await createAgent(backend, ALICE, {
      name: "Key Ops",
      tools: [{ toolId: "web_search", toolName: "Web Search" }],
      mode: "read-only",
    });
    const deployment = await alice.mutation(api.deployments.deploy, {
      agentId,
      environment: "production",
    });
    const key = await alice.action(api.apiKeys.create, {
      deploymentId: deployment.deploymentId,
      name: "Ops key",
    });

    await expect(bob.mutation(api.apiKeys.revoke, { apiKeyId: key.apiKeyId })).rejects.toThrow(
      /NOT_FOUND/,
    );
    const revoked = await alice.mutation(api.apiKeys.revoke, { apiKeyId: key.apiKeyId });
    expect(revoked).toBeTruthy();
  });

  it("deployment remove returns (never silently fails) and refuses a foreign row", async () => {
    const backend = newBackend();
    const alice = backend.withIdentity(ALICE);
    const bob = backend.withIdentity(BOB);
    const { agentId } = await createAgent(backend, ALICE, {
      name: "Deploy Ops",
      tools: [{ toolId: "web_search", toolName: "Web Search" }],
      mode: "read-only",
    });
    const deployment = await alice.mutation(api.deployments.deploy, {
      agentId,
      environment: "production",
    });

    await expect(
      bob.mutation(api.deployments.remove, { deploymentId: deployment.deploymentId }),
    ).rejects.toThrow(/NOT_FOUND/);
    // The owner's remove settles (no silent failure) and the row is really gone.
    await alice.mutation(api.deployments.remove, { deploymentId: deployment.deploymentId });
    expect(await alice.query(api.deployments.listByAgent, { agentId })).toHaveLength(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// FSA-11 — scheduler UI / backend alignment
// ─────────────────────────────────────────────────────────────────────────────
describe("FSA-11 — cadence policy is shared by UI and backend", () => {
  it("the UI never offers a cadence below the enforced minimum", () => {
    expect(SCHEDULE_MIN_CADENCE_MINUTES).toBe(15);
    expect(SCHEDULE_SWEEP_INTERVAL_MINUTES).toBe(5);
    expect(minCadenceMinutes({})).toBe(15);

    for (const floor of [15, 30, 60, 120, NaN]) {
      for (const option of supportedCadenceOptions(floor)) {
        expect(cadenceAllowed(option.cadence, {})).toBe(true);
        if (option.cadence.kind === "minutes") {
          expect(option.cadence.every).toBeGreaterThanOrEqual(SCHEDULE_MIN_CADENCE_MINUTES);
        }
      }
    }

    const options = supportedCadenceOptions();
    expect(options.map((o) => o.key)).toEqual(["15m", "30m", "60m", "daily"]);
    expect(options.map((o) => o.label)).toEqual([
      "Every 15 minutes",
      "Every 30 minutes",
      "Every 1 hour",
      "Every day at 08:00 UTC",
    ]);
    // The audit found this exact option while the backend refused it.
    expect(options.some((o) => o.label === "Every 5 minutes")).toBe(false);
    expect(options.some((o) => o.cadence.kind === "minutes" && o.cadence.every === 5)).toBe(false);
  });

  it("the backend refuses a 5-minute cadence and accepts the UI options", async () => {
    // Parsing/the policy layer refuses a sub-minimum expression outright.
    expect(parseCadence("every 5 minutes")).toBeNull();
    expect(parseCadence("every 15 minutes")).toEqual({ kind: "minutes", every: 15 });
    expect(cadenceAllowed({ kind: "minutes", every: 5 })).toBe(false);
    expect(cadenceRefusalMessage({})).toContain("15 minutes");

    const backend = newBackend();
    const alice = backend.withIdentity(ALICE);
    const { agentId } = await createAgent(backend, ALICE, {
      name: "Cadence Guard",
      tools: [],
      mode: "read-only",
    });

    await expect(
      alice.mutation(api.schedules.create, {
        agentId,
        name: "too fast",
        cadence: { kind: "minutes", every: 5 },
        input: "tick",
        mode: "demo",
      }),
    ).rejects.toThrow(/SCHEDULER_INVALID_SCHEDULE/);

    // Every cadence the UI can produce is accepted by the backend.
    for (const option of supportedCadenceOptions()) {
      await expect(
        alice.mutation(api.schedules.create, {
          agentId,
          name: `ok-${option.key}`,
          cadence: option.cadence,
          input: "tick",
          mode: "demo",
        }),
      ).resolves.toBeTruthy();
    }
  });
});
