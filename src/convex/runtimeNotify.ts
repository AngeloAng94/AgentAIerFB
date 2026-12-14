"use node";

// Node runtime: the delivery path reuses the hardened outbound HTTP guard
// (DNS resolution + address pinning), which the default Convex runtime cannot
// load.

import type { ActionCtx } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { decryptSecret, signPayload, type VaultRow } from "./secretVault";
import { SECRET_NOTIFICATION_WEBHOOK } from "./secretNames";
import { approvalExpiresAt } from "./approvals";
import {
  APPROVAL_NOTIFICATION_CHANNEL,
  approvalIdempotencyKey,
  buildApprovalPayload,
  deliverApprovalWebhook,
  serializeApprovalPayload,
} from "../lib/agent/approvalNotify";
import type { RunPersistence } from "./runtimePersistence";

/**
 * Approval notification — the real delivery channel.
 *
 * Pausing is only useful when a human is actually told. The channel is the
 * owner's own endpoint (encrypted in the vault, or the deployment environment
 * variable as an operator fallback), the payload carries no secret, the
 * signature proves the origin, and the outcome is written to the execution
 * trace AND to the `approvalNotifications` audit table.
 */

export async function resolveNotificationTarget(
  ctx: ActionCtx,
  ownerId: string,
): Promise<{ url: string; source: "owner" | "environment" } | null> {
  try {
    const row = (await ctx.runQuery(internal.secretStore.readForOwner, {
      userId: ownerId,
      name: SECRET_NOTIFICATION_WEBHOOK,
    })) as VaultRow | null;
    if (row) return { url: await decryptSecret(row.valueCipher), source: "owner" };
  } catch {
    // A vault problem must never hide the gate: fall back to the environment.
  }
  const envUrl = (process.env.AGENTAIER_APPROVAL_WEBHOOK_URL ?? "").trim();
  return envUrl ? { url: envUrl, source: "environment" } : null;
}

export function targetHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "(invalid)";
  }
}

/**
 * Tell a human that a run is blocked on their decision.
 * Never throws: a delivery problem is recorded and the gate stays decidable.
 */
export async function notifyApprovalGate(
  ctx: ActionCtx,
  p: Pick<RunPersistence, "addStep">,
  input: {
    ownerId: string;
    agentId: Id<"agents">;
    executionId: Id<"executions">;
    approvalId: Id<"approvals"> | undefined;
    toolName: string;
    reason: string;
    order: number;
  },
): Promise<void> {
  const addStep = async (status: string, name: string, output: string) => {
    try {
      await p.addStep({
        executionId: input.executionId,
        order: input.order,
        type: "notification",
        name,
        status,
        output,
        requiresApproval: false,
      });
    } catch {
      // The trace is best effort: never break a paused run over a log entry.
    }
  };

  if (!input.approvalId) {
    await addStep("skipped", "Approval notification", "No approval record was available.");
    return;
  }

  const createdAt = Date.now();
  const payload = buildApprovalPayload({
    approvalId: String(input.approvalId),
    executionId: String(input.executionId),
    agentId: String(input.agentId),
    toolName: input.toolName,
    reason: input.reason,
    createdAt,
    expiresAt: approvalExpiresAt(createdAt),
  });
  const body = serializeApprovalPayload(payload);
  const idempotencyKey = approvalIdempotencyKey(
    String(input.approvalId),
    String(input.executionId),
  );

  const target = await resolveNotificationTarget(ctx, input.ownerId);
  if (!target) {
    try {
      const begun = await ctx.runMutation(internal.approvalNotifications.beginDelivery, {
        userId: input.ownerId,
        approvalId: input.approvalId,
        executionId: input.executionId,
        channel: APPROVAL_NOTIFICATION_CHANNEL,
        targetHost: "(not configured)",
        idempotencyKey,
      });
      if (begun.deliveryId) {
        await ctx.runMutation(internal.approvalNotifications.finishDelivery, {
          userId: input.ownerId,
          deliveryId: begun.deliveryId,
          status: "skipped",
          detail: "NOT_CONFIGURED: no approval notification channel is configured.",
        });
      }
    } catch {
      // Audit best effort.
    }
    await addStep(
      "skipped",
      "Approval notification skipped",
      "No approval notification channel is configured (Settings → Approvals). The gate stays decidable in AgentAIer → Test Lab.",
    );
    return;
  }

  const host = targetHost(target.url);
  let deliveryId: Id<"approvalNotifications"> | null = null;
  try {
    const begun = await ctx.runMutation(internal.approvalNotifications.beginDelivery, {
      userId: input.ownerId,
      approvalId: input.approvalId,
      executionId: input.executionId,
      channel: APPROVAL_NOTIFICATION_CHANNEL,
      targetHost: host,
      idempotencyKey,
    });
    if (begun.duplicate || !begun.deliveryId) {
      await addStep(
        "skipped",
        "Approval notification already delivered",
        "This approval was already notified (idempotent): no second notification was sent.",
      );
      return;
    }
    deliveryId = begun.deliveryId;

    let signature: string;
    try {
      signature = await signPayload(body);
    } catch (err) {
      const detail = err instanceof Error ? err.message.slice(0, 200) : "SIGNING_UNAVAILABLE";
      await ctx.runMutation(internal.approvalNotifications.finishDelivery, {
        userId: input.ownerId,
        deliveryId,
        status: "failed",
        detail: `SIGNING_UNAVAILABLE: ${detail}`,
      });
      await addStep("failed", "Approval notification failed", `The payload could not be signed: ${detail}`);
      return;
    }

    const outcome = await deliverApprovalWebhook({ url: target.url, body, signature, idempotencyKey });
    await ctx.runMutation(internal.approvalNotifications.finishDelivery, {
      userId: input.ownerId,
      deliveryId,
      status: outcome.ok ? "delivered" : "failed",
      httpStatus: outcome.status,
      detail: outcome.ok
        ? `DELIVERED: posted to ${host} (${target.source} channel).`
        : `DELIVERY_FAILED: ${outcome.error ?? "unknown error"}`,
    });

    if (outcome.ok) {
      await ctx.runMutation(internal.approvals.markNotified, {
        userId: input.ownerId,
        approvalId: input.approvalId,
        at: Date.now(),
      });
      await addStep(
        "completed",
        "Approval notification delivered",
        `Notified ${host} (${target.source} channel) that approval ${String(input.approvalId)} is waiting. Payload carries ids and the tool name only — no credential.`,
      );
      return;
    }
    await addStep(
      "failed",
      "Approval notification failed",
      `Delivery to ${host} failed: ${outcome.error ?? "unknown error"}. The gate is still decidable in AgentAIer → Test Lab.`,
    );
  } catch (err) {
    const detail = err instanceof Error ? err.message.slice(0, 200) : String(err);
    if (deliveryId) {
      try {
        await ctx.runMutation(internal.approvalNotifications.finishDelivery, {
          userId: input.ownerId,
          deliveryId,
          status: "failed",
          detail: `DELIVERY_FAILED: ${detail}`,
        });
      } catch {
        // Audit best effort.
      }
    }
    await addStep("failed", "Approval notification failed", `Notification error: ${detail}`);
  }
}
