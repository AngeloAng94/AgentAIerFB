/// <reference types="vite/client" />

/**
 * AgentAIer — P0.7: the human approval notification channel.
 *
 * `WAITING_APPROVAL → notification → human → approve/reject → resume/cancel`
 * with a REAL delivery (an HTTP POST to the owner's endpoint, signed, idempotent
 * and audited) instead of an internal status that nobody is told about.
 *
 * Verified here: authorization (each owner is notified only on their own
 * channel, and cannot read the other's), expiration (an unanswered gate is
 * closed), idempotency (a retried notification is a no-op), auditability (the
 * delivery is a row AND a trace step) and the full flow down to exactly one side
 * effect after approval.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ALICE,
  BOB,
  clearLlmEnv,
  createAgent,
  newBackend,
  startJsonServer,
  startProvider,
  startServer,
} from "./harness";
import { api, internal } from "../../convex/_generated/api";
import { signPayload } from "../../convex/secretVault";

const restoreEnv = clearLlmEnv();
beforeAll(() => {
  // The notification receiver is a trusted loopback endpoint: the outbound
  // guard is opened for exactly this file (the SSRF suite proves the default).
  process.env.AGENT_HTTP_ALLOW_PRIVATE = "1";
  delete process.env.AGENTAIER_APPROVAL_WEBHOOK_URL;
});
afterAll(() => restoreEnv());

const LLM_KEY = "sk-notification-suite-77c1";

function gatedToolCall(url: string) {
  return JSON.stringify({
    reasoning: "Perform the gated action",
    toolId: "http_api",
    toolInput: { method: "GET", url },
    requiresApproval: true,
  });
}

const FINAL = JSON.stringify({ reasoning: "Done", finalOutput: "Gated action handled." });

async function gatedAgent(backend: ReturnType<typeof newBackend>, providerBaseUrl: string, effectUrl: string) {
  const created = await createAgent(backend, ALICE, {
    name: "Notification Runner",
    tools: [{ toolId: "http_api", toolName: "HTTP API" }],
    mode: "read-create",
    requiresApproval: ["HTTP API"],
  });
  await created.client.mutation(api.settings.save, {
    llmProvider: "openai-compatible",
    llmBaseUrl: providerBaseUrl,
    llmModel: "gpt-4o-mini",
    llmApiKey: LLM_KEY,
    llmMode: "live",
  });
  void effectUrl;
  return created;
}

describe("P0.7 — approval notification", () => {
  it("notifies a real channel and completes the flow after a human approves", async () => {
    const receiver = await startJsonServer({ received: true });
    const effect = await startJsonServer({ value: "NOTIFY_FLOW_4820" });
    const provider = await startProvider([gatedToolCall(effect.url("/gated")), FINAL]);
    const backend = newBackend();
    const { client, agentId } = await gatedAgent(backend, provider.baseUrl, effect.url("/gated"));

    try {
      // 1. The owner configures their notification channel (stored encrypted).
      const target = await client.action(api.settings.setNotificationTarget, {
        webhookUrl: receiver.url("/hooks/approvals"),
      });
      expect(target).toEqual({ configured: true, host: `${receiver.host}:${receiver.port}` });
      expect(await backend.run(async (ctx) => JSON.stringify(await ctx.db.query("secrets").collect()))).not.toContain(
        "/hooks/approvals",
      );

      // 2. WAITING_APPROVAL → notification
      const paused = await client.action(api.runtime.executeAgent, {
        agentId,
        input: "Do the gated action.",
      });
      expect(paused.status).toBe("waiting_approval");
      expect(effect.hits).toBe(0); // nothing ran before the human decided

      expect(receiver.hits).toBe(1);
      const delivered = receiver.requests[0];
      expect(delivered.method).toBe("POST");
      expect(delivered.path).toBe("/hooks/approvals");
      const signature = String(delivered.headers["x-agentai-er-signature"]);
      // The signature is a real HMAC over the exact body.
      expect(signature).toBe(await signPayload(delivered.body));

      const body = JSON.parse(delivered.body) as Record<string, unknown>;
      expect(body.event).toBe("approval.required");
      expect(body.toolName).toBe("HTTP API");
      expect(body.executionId).toBe(String(paused.executionId));
      expect(Number(body.expiresAt)).toBeGreaterThan(Number(body.createdAt));
      expect(String(body.productPath)).toContain("/test?execution=");
      // No credential, no target URL and no tool input in the payload.
      expect(delivered.body).not.toContain(LLM_KEY);
      expect(delivered.body).not.toContain("127.0.0.1");
      expect(JSON.stringify(body)).not.toContain("Bearer");

      // 3. Auditability: a row AND a trace step.
      const audit = await client.query(api.approvalNotifications.listByExecution, {
        executionId: paused.executionId,
      });
      expect(audit).toHaveLength(1);
      expect(audit[0].status).toBe("delivered");
      expect(audit[0].attempts).toBe(1);
      expect(audit[0].channel).toBe("webhook");
      expect(audit[0].targetHost).toBe(`${receiver.host}:${receiver.port}`);
      expect(audit[0].httpStatus).toBe(200);
      expect(audit[0].idempotencyKey).toBe(String(body.idempotencyKey));

      const execution = await client.query(api.executions.get, {
        executionId: paused.executionId,
      });
      const notificationStep = execution?.steps.find((s) => s.type === "notification");
      expect(notificationStep?.status).toBe("completed");
      expect(String(notificationStep?.output ?? "")).toContain("no credential");

      const approvals = await client.query(api.approvals.listByExecution, {
        executionId: paused.executionId,
      });
      expect(approvals).toHaveLength(1);
      expect(approvals[0].status).toBe("pending");
      expect(approvals[0].notifiedAt).toBeGreaterThan(0);
      expect(approvals[0].expiresAt).toBeGreaterThan(Date.now());

      // 4. Human → approve → resume, with exactly one side effect.
      const resumed = await client.action(api.runtime.resumeAfterApproval, {
        executionId: paused.executionId,
        approved: true,
      });
      expect(resumed.status).toBe("completed");
      expect(effect.hits).toBe(1);

      // A duplicate decision neither executes again nor notifies again.
      const replay = await client.action(api.runtime.resumeAfterApproval, {
        executionId: paused.executionId,
        approved: true,
      });
      expect((replay as { duplicate?: boolean }).duplicate).toBe(true);
      expect(effect.hits).toBe(1);
      expect(receiver.hits).toBe(1);
    } finally {
      await provider.close();
      await receiver.close();
      await effect.close();
    }
  });

  it("notifies each owner only on their own channel (authorization)", async () => {
    const aliceReceiver = await startJsonServer({ owner: "alice" });
    const bobReceiver = await startJsonServer({ owner: "bob" });
    const aliceEffect = await startJsonServer({ value: "ALICE_EFFECT_1" });
    const bobEffect = await startJsonServer({ value: "BOB_EFFECT_1" });
    const aliceProvider = await startProvider([gatedToolCall(aliceEffect.url("/gated")), FINAL]);
    const bobProvider = await startProvider([gatedToolCall(bobEffect.url("/gated")), FINAL]);
    const backend = newBackend();

    const aliceCreated = await createAgent(backend, ALICE, {
      name: "Alice Notify Agent",
      tools: [{ toolId: "http_api", toolName: "HTTP API" }],
      mode: "read-create",
      requiresApproval: ["HTTP API"],
    });
    const bobCreated = await createAgent(backend, BOB, {
      name: "Bob Notify Agent",
      tools: [{ toolId: "http_api", toolName: "HTTP API" }],
      mode: "read-create",
      requiresApproval: ["HTTP API"],
    });
    const alice = backend.withIdentity(ALICE);
    const bob = backend.withIdentity(BOB);

    await alice.mutation(api.settings.save, {
      llmProvider: "openai-compatible",
      llmBaseUrl: aliceProvider.baseUrl,
      llmApiKey: "sk-alice-notify",
      llmMode: "live",
    });
    await bob.mutation(api.settings.save, {
      llmProvider: "openai-compatible",
      llmBaseUrl: bobProvider.baseUrl,
      llmApiKey: "sk-bob-notify",
      llmMode: "live",
    });

    try {
      await alice.action(api.settings.setNotificationTarget, {
        webhookUrl: aliceReceiver.url("/alice"),
      });
      await bob.action(api.settings.setNotificationTarget, {
        webhookUrl: bobReceiver.url("/bob"),
      });

      // Bob cannot read or overwrite Alice's channel.
      expect(await bob.action(api.settings.getNotificationTarget, {})).toMatchObject({
        configured: true,
        webhookUrl: bobReceiver.url("/bob"),
      });

      const aliceRun = await alice.action(api.runtime.executeAgent, {
        agentId: aliceCreated.agentId,
        input: "Alice's gated action.",
      });
      const bobRun = await bob.action(api.runtime.executeAgent, {
        agentId: bobCreated.agentId,
        input: "Bob's gated action.",
      });
      expect(aliceRun.status).toBe("waiting_approval");
      expect(bobRun.status).toBe("waiting_approval");

      // Each owner was told exactly once, on their own endpoint.
      expect(aliceReceiver.hits).toBe(1);
      expect(bobReceiver.hits).toBe(1);
      expect(aliceReceiver.requests[0].path).toBe("/alice");
      expect(bobReceiver.requests[0].path).toBe("/bob");
      expect(aliceReceiver.requests[0].body).toContain(String(aliceRun.executionId));
      expect(aliceReceiver.requests[0].body).not.toContain(String(bobRun.executionId));
      expect(bobReceiver.requests[0].body).not.toContain(String(aliceRun.executionId));

      // The audit rows belong to the owner of the execution.
      const rows = (await backend.run(async (ctx) =>
        ctx.db.query("approvalNotifications").collect(),
      )) as Array<{ userId: string; executionId: string }>;
      expect(rows).toHaveLength(2);
      expect(rows.find((r) => r.executionId === String(aliceRun.executionId))?.userId).toContain("alice");
      expect(rows.find((r) => r.executionId === String(bobRun.executionId))?.userId).toContain("bob");

      // Bob can neither read the audit trail nor decide Alice's gate.
      await expect(
        bob.query(api.approvalNotifications.listByExecution, {
          executionId: aliceRun.executionId,
        }),
      ).rejects.toThrow(/NOT_FOUND/);
      await expect(
        bob.query(api.approvals.listByExecution, { executionId: aliceRun.executionId }),
      ).rejects.toThrow(/NOT_FOUND/);
      await expect(
        bob.action(api.runtime.resumeAfterApproval, {
          executionId: aliceRun.executionId,
          approved: true,
        }),
      ).rejects.toThrow(/NOT_FOUND/);
      expect(aliceEffect.hits).toBe(0);
      expect(bobEffect.hits).toBe(0);
    } finally {
      await aliceProvider.close();
      await bobProvider.close();
      await aliceReceiver.close();
      await bobReceiver.close();
      await aliceEffect.close();
      await bobEffect.close();
    }
  });

  it("records a failed delivery without ever blocking the gate", async () => {
    const receiver = await startServer((_req, res) => {
      res.statusCode = 500;
      res.end("boom");
    });
    const effect = await startJsonServer({ value: "AFTER_FAILED_NOTIFY_9910" });
    const provider = await startProvider([gatedToolCall(effect.url("/gated")), FINAL]);
    const backend = newBackend();
    const { client, agentId } = await gatedAgent(backend, provider.baseUrl, effect.url("/gated"));

    try {
      await client.action(api.settings.setNotificationTarget, { webhookUrl: receiver.url("/down") });
      const paused = await client.action(api.runtime.executeAgent, {
        agentId,
        input: "Do the gated action.",
      });
      expect(paused.status).toBe("waiting_approval");
      expect(receiver.hits).toBe(1);

      const audit = await client.query(api.approvalNotifications.listByExecution, {
        executionId: paused.executionId,
      });
      expect(audit[0].status).toBe("failed");
      expect(audit[0].httpStatus).toBe(500);
      expect(String(audit[0].detail ?? "")).toContain("DELIVERY_FAILED");

      const execution = await client.query(api.executions.get, {
        executionId: paused.executionId,
      });
      const step = execution?.steps.find((s) => s.type === "notification");
      expect(step?.status).toBe("failed");

      // The gate is still decidable and still produces exactly one effect.
      const resumed = await client.action(api.runtime.resumeAfterApproval, {
        executionId: paused.executionId,
        approved: true,
      });
      expect(resumed.status).toBe("completed");
      expect(effect.hits).toBe(1);
    } finally {
      await provider.close();
      await receiver.close();
      await effect.close();
    }
  });

  it("reports a skipped notification when no channel is configured — and stays decidable", async () => {
    const effect = await startJsonServer({ value: "NO_CHANNEL_3355" });
    const provider = await startProvider([gatedToolCall(effect.url("/gated")), FINAL]);
    const backend = newBackend();
    const { client, agentId } = await gatedAgent(backend, provider.baseUrl, effect.url("/gated"));

    try {
      const paused = await client.action(api.runtime.executeAgent, {
        agentId,
        input: "Do the gated action.",
      });
      expect(paused.status).toBe("waiting_approval");

      const audit = await client.query(api.approvalNotifications.listByExecution, {
        executionId: paused.executionId,
      });
      expect(audit).toHaveLength(1);
      expect(audit[0].status).toBe("skipped");
      expect(String(audit[0].detail ?? "")).toContain("NOT_CONFIGURED");

      const execution = await client.query(api.executions.get, {
        executionId: paused.executionId,
      });
      const step = execution?.steps.find((s) => s.type === "notification");
      expect(step?.status).toBe("skipped");
      expect(String(step?.output ?? "")).toContain("No approval notification channel");

      const resumed = await client.action(api.runtime.resumeAfterApproval, {
        executionId: paused.executionId,
        approved: true,
      });
      expect(resumed.status).toBe("completed");
      expect(effect.hits).toBe(1);
    } finally {
      await provider.close();
      await effect.close();
    }
  });

  it("closes an unanswered gate when it expires instead of waiting forever", async () => {
    const receiver = await startJsonServer({ received: true });
    const effect = await startJsonServer({ value: "EXPIRED_8822" });
    const provider = await startProvider([gatedToolCall(effect.url("/gated")), FINAL]);
    const backend = newBackend();
    const { client, agentId } = await gatedAgent(backend, provider.baseUrl, effect.url("/gated"));

    try {
      await client.action(api.settings.setNotificationTarget, { webhookUrl: receiver.url("/expiry") });
      const paused = await client.action(api.runtime.executeAgent, {
        agentId,
        input: "Do the gated action.",
      });
      expect(paused.status).toBe("waiting_approval");

      const approvals = await client.query(api.approvals.listByExecution, {
        executionId: paused.executionId,
      });
      const approval = approvals[0];
      expect(approval.expiresAt).toBeGreaterThan(Date.now());

      // A sweep before the deadline closes nothing.
      const early = await backend.mutation(internal.approvals.expireDue, { now: Date.now() });
      expect(early.expired).toBe(0);

      const swept = await backend.mutation(internal.approvals.expireDue, {
        now: approval.expiresAt + 1,
      });
      expect(swept.expired).toBe(1);
      expect(swept.closedExecutions).toContain(String(paused.executionId));

      const after = await client.query(api.approvals.listByExecution, {
        executionId: paused.executionId,
      });
      expect(after[0].status).toBe("expired");

      const execution = await client.query(api.executions.get, {
        executionId: paused.executionId,
      });
      expect(execution?.status).toBe("cancelled");
      expect(execution?.error?.code).toBe("APPROVAL_EXPIRED");
      expect(execution?.steps.find((s) => s.status === "awaiting-approval")).toBeUndefined();

      // An expired gate can neither be resumed nor decided afterwards.
      await expect(
        client.action(api.runtime.resumeAfterApproval, {
          executionId: paused.executionId,
          approved: true,
        }),
      ).rejects.toThrow(/not waiting for approval/i);
      await expect(
        client.mutation(api.approvals.decide, { approvalId: approval._id, approved: true }),
      ).rejects.toThrow(/already been decided/i);
      expect(effect.hits).toBe(0);
      expect(receiver.hits).toBe(1); // the human WAS told; they just did not answer
    } finally {
      await provider.close();
      await receiver.close();
      await effect.close();
    }
  });

  it("treats a retried notification for the same gate as a no-op", async () => {
    const receiver = await startJsonServer({ received: true });
    const effect = await startJsonServer({ value: "IDEMPOTENT_7741" });
    const provider = await startProvider([gatedToolCall(effect.url("/gated")), FINAL]);
    const backend = newBackend();
    const { client, agentId } = await gatedAgent(backend, provider.baseUrl, effect.url("/gated"));

    try {
      await client.action(api.settings.setNotificationTarget, { webhookUrl: receiver.url("/once") });
      const paused = await client.action(api.runtime.executeAgent, {
        agentId,
        input: "Do the gated action.",
      });
      const approvals = await client.query(api.approvals.listByExecution, {
        executionId: paused.executionId,
      });
      const approvalId = approvals[0]._id;
      const key = `approval:${String(paused.executionId)}:${String(approvalId)}`;
      expect(receiver.hits).toBe(1);

      // Exactly what a retry of the delivery would do.
      const retry = await backend.mutation(internal.approvalNotifications.beginDelivery, {
        userId: "user_alice",
        approvalId,
        executionId: paused.executionId,
        channel: "webhook",
        targetHost: `${receiver.host}:${receiver.port}`,
        idempotencyKey: key,
      });
      expect(retry.duplicate).toBe(true);
      expect(receiver.hits).toBe(1);

      const audit = await client.query(api.approvalNotifications.listByExecution, {
        executionId: paused.executionId,
      });
      expect(audit).toHaveLength(1);
      expect(audit[0].idempotencyKey).toBe(key);
      expect(audit[0].attempts).toBe(1);
    } finally {
      await provider.close();
      await receiver.close();
      await effect.close();
    }
  });
});
