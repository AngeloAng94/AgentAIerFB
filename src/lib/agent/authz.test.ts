import { describe, expect, it } from "vitest";
import {
  AuthzError,
  isOwned,
  ownsAgent,
  requireOwnedAgent,
  requireOwnedApproval,
  requireOwnedDocument,
  requireOwnedEvaluation,
  requireOwnedExecution,
  requireOwnedStep,
  requireUserId,
} from "../../convex/authz";
import type { QueryCtx } from "../../convex/_generated/server";

/**
 * Server-side authorization contract:
 *  - identity is read from the auth context, never from arguments;
 *  - a resource owned by another user answers exactly like a missing resource
 *    (NOT_FOUND), so foreign IDs cannot be probed.
 */

const ALICE = "users_alice";
const BOB = "users_bob";

const ALICE_AGENT = "agents_alice";
const BOB_AGENT = "agents_bob";
const ALICE_EXECUTION = "executions_alice";
const BOB_EXECUTION = "executions_bob";
const ALICE_DOC = "knowledgeDocuments_alice";
const BOB_DOC = "knowledgeDocuments_bob";
const ALICE_EVAL = "evaluations_alice";
const BOB_EVAL = "evaluations_bob";
const BOB_APPROVAL = "approvals_bob";
const BOB_STEP = "executionSteps_bob";

const docs: Record<string, Record<string, unknown>> = {
  [ALICE_AGENT]: { _id: ALICE_AGENT, userId: ALICE, name: "Alice FinOps" },
  [BOB_AGENT]: { _id: BOB_AGENT, userId: BOB, name: "Bob IT Support" },
  [ALICE_EXECUTION]: { _id: ALICE_EXECUTION, userId: ALICE, agentId: ALICE_AGENT, status: "completed" },
  [BOB_EXECUTION]: { _id: BOB_EXECUTION, userId: BOB, agentId: BOB_AGENT, status: "completed" },
  // Bob's knowledge document (Bob's agent, Bob's user id)
  [BOB_DOC]: {
    _id: BOB_DOC,
    agentId: BOB_AGENT,
    userId: BOB,
    name: "bob-runbook.md",
    status: "ready",
  },
  // Bob's evaluation case, linked through Bob's agent
  [BOB_EVAL]: { _id: BOB_EVAL, agentId: BOB_AGENT, name: "bob case", input: "x" },
  // Bob's approval + step, linked through Bob's execution
  [BOB_APPROVAL]: {
    _id: BOB_APPROVAL,
    executionId: BOB_EXECUTION,
    toolName: "Email Sender",
    status: "pending",
  },
  [BOB_STEP]: { _id: BOB_STEP, executionId: BOB_EXECUTION, order: 1, type: "approval" },
};

/** Minimal Convex-like ctx: only what the authorization helpers touch. */
function ctxFor(userId: string | null): QueryCtx {
  return {
    auth: {
      getUserIdentity: async () => (userId ? { subject: userId, tokenIdentifier: `t|${userId}` } : null),
    },
    db: {
      get: async (id: string) => docs[id] ?? null,
      query: () => {
        throw new Error("ownership helpers must only use db.get");
      },
    },
  } as unknown as QueryCtx;
}

describe("ownership primitives", () => {
  it("matches owners by string comparison of the stored userId", () => {
    expect(isOwned(ALICE, ALICE as never)).toBe(true);
    expect(isOwned(BOB, ALICE as never)).toBe(false);
    expect(isOwned(undefined, ALICE as never)).toBe(false);
    expect(isOwned(null, ALICE as never)).toBe(false);
  });
});

describe("requireUserId", () => {
  it("returns the authenticated id", async () => {
    await expect(requireUserId(ctxFor(ALICE))).resolves.toBe(ALICE);
  });

  it("refuses anonymous callers with AUTH_REQUIRED", async () => {
    await expect(requireUserId(ctxFor(null))).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
  });
});

describe("agent ownership", () => {
  it("loads an agent for its owner", async () => {
    const agent = await requireOwnedAgent(ctxFor(ALICE), ALICE_AGENT as never);
    expect(agent.name).toBe("Alice FinOps");
  });

  it("denies another user's agent with NOT_FOUND (no existence leak)", async () => {
    await expect(requireOwnedAgent(ctxFor(ALICE), BOB_AGENT as never)).rejects.toBeInstanceOf(
      AuthzError,
    );
    await expect(requireOwnedAgent(ctxFor(ALICE), BOB_AGENT as never)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("reports the same NOT_FOUND shape for an unknown id", async () => {
    await expect(requireOwnedAgent(ctxFor(ALICE), "agents_missing" as never)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("probes ownership without throwing (read endpoints return null)", async () => {
    await expect(ownsAgent(ctxFor(ALICE), ALICE_AGENT as never)).resolves.toBe(true);
    await expect(ownsAgent(ctxFor(ALICE), BOB_AGENT as never)).resolves.toBe(false);
    await expect(ownsAgent(ctxFor(null), ALICE_AGENT as never)).resolves.toBe(false);
  });
});

describe("execution ownership", () => {
  it("denies executions belonging to another user", async () => {
    await expect(requireOwnedExecution(ctxFor(ALICE), BOB_EXECUTION as never)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("allows the owner", async () => {
    const execution = await requireOwnedExecution(ctxFor(BOB), BOB_EXECUTION as never);
    expect(execution.status).toBe("completed");
  });
});

/** Await a denied call and return the thrown AuthzError. */
async function denial(call: Promise<unknown>): Promise<AuthzError> {
  try {
    await call;
  } catch (err) {
    if (err instanceof AuthzError) return err;
    throw err;
  }
  throw new Error("expected the call to be denied, but it resolved");
}

describe("no data leak through foreign IDs", () => {
  it("answers a foreign agent id exactly like a missing one", async () => {
    const foreign = await denial(requireOwnedAgent(ctxFor(ALICE), BOB_AGENT as never));
    const missing = await denial(requireOwnedAgent(ctxFor(ALICE), "agents_nope" as never));
    expect(foreign).toBeInstanceOf(AuthzError);
    expect(missing).toBeInstanceOf(AuthzError);
    // Identical code AND message: the response never confirms existence.
    expect(foreign.code).toBe(missing.code);
    expect(foreign.message).toBe(missing.message);
    expect(foreign.message).not.toContain(BOB_AGENT);
  });

  it("denies a foreign execution id", async () => {
    await expect(requireOwnedExecution(ctxFor(ALICE), BOB_EXECUTION as never)).rejects.toMatchObject(
      { code: "NOT_FOUND" },
    );
  });

  it("denies a foreign knowledge document (also when the agent is foreign)", async () => {
    await expect(requireOwnedDocument(ctxFor(ALICE), BOB_DOC as never)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("denies a foreign evaluation case", async () => {
    await expect(requireOwnedEvaluation(ctxFor(ALICE), BOB_EVAL as never)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("denies a foreign approval (execution → agent → user)", async () => {
    await expect(requireOwnedApproval(ctxFor(ALICE), BOB_APPROVAL as never)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("denies a foreign execution step", async () => {
    await expect(requireOwnedStep(ctxFor(ALICE), BOB_STEP as never)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("allows the owner for every resource type", async () => {
    await expect(requireOwnedDocument(ctxFor(BOB), BOB_DOC as never)).resolves.toMatchObject({
      name: "bob-runbook.md",
    });
    await expect(requireOwnedEvaluation(ctxFor(BOB), BOB_EVAL as never)).resolves.toMatchObject({
      name: "bob case",
    });
    await expect(requireOwnedApproval(ctxFor(BOB), BOB_APPROVAL as never)).resolves.toMatchObject({
      status: "pending",
    });
    await expect(requireOwnedStep(ctxFor(BOB), BOB_STEP as never)).resolves.toMatchObject({
      type: "approval",
    });
  });

  it("refuses every resource for an anonymous caller with AUTH_REQUIRED", async () => {
    await expect(requireOwnedDocument(ctxFor(null), ALICE_DOC as never)).rejects.toMatchObject({
      code: "AUTH_REQUIRED",
    });
    await expect(requireOwnedEvaluation(ctxFor(null), ALICE_EVAL as never)).rejects.toMatchObject({
      code: "AUTH_REQUIRED",
    });
    await expect(requireOwnedApproval(ctxFor(null), BOB_APPROVAL as never)).rejects.toMatchObject({
      code: "AUTH_REQUIRED",
    });
    await expect(requireOwnedStep(ctxFor(null), BOB_STEP as never)).rejects.toMatchObject({
      code: "AUTH_REQUIRED",
    });
  });
});
