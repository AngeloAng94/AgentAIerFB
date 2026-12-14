// ── AgentAIer: approval notification delivery (real channel) ─────────────────
//
// A run that pauses for human sign-off is useless if nobody is told. This module
// is the delivery contract of the REAL channel: an HTTP POST to an endpoint the
// owner configured (Settings → Approvals), signed with the deployment key so the
// receiver can verify it, and carrying a stable idempotency key so a retry can
// never be mistaken for a second approval request.
//
// What it deliberately does NOT do:
//   • no secret ever travels in the payload (ids, tool name and timestamps only);
//   • the URL is the operator's own endpoint, so the outbound allowlist for tools
//     does not apply — but the private/metadata address classification and the
//     redirect re-validation DO, on every delivery;
//   • a delivery failure never changes the run's state: it is recorded, and the
//     gate remains decidable in the product.

import { guardedHttpRequest, httpPolicyFromEnv, type HttpPolicy } from "./urlSafety";

export const APPROVAL_NOTIFICATION_CHANNEL = "webhook";
export const NOTIFICATION_EVENT = "approval.required";

export interface ApprovalNotificationPayload {
  /** Event name, so a receiver can route one endpoint to several events. */
  event: typeof NOTIFICATION_EVENT;
  approvalId: string;
  executionId: string;
  agentId: string;
  toolName: string;
  reason: string;
  createdAt: number;
  /** After this instant the gate is closed by the expiry sweep. */
  expiresAt: number;
  /** Real in-product route where a human decides (relative to the app URL). */
  productPath: string;
  productHint: string;
  /** Stable per gate: a duplicate delivery carries the same key. */
  idempotencyKey: string;
}

export interface ApprovalNotificationInput {
  approvalId: string;
  executionId: string;
  agentId: string;
  toolName: string;
  reason: string;
  createdAt: number;
  expiresAt: number;
}

/** One stable key per approval gate (never per attempt). */
export function approvalIdempotencyKey(approvalId: string, executionId: string): string {
  return `approval:${executionId}:${approvalId}`;
}

export function buildApprovalPayload(input: ApprovalNotificationInput): ApprovalNotificationPayload {
  return {
    event: NOTIFICATION_EVENT,
    approvalId: input.approvalId,
    executionId: input.executionId,
    agentId: input.agentId,
    toolName: input.toolName,
    reason: input.reason,
    createdAt: input.createdAt,
    expiresAt: input.expiresAt,
    productPath: `/agent/${input.agentId}/test?execution=${input.executionId}`,
    productHint: "AgentAIer → Agent Studio → Test Lab → approve or reject this step",
    idempotencyKey: approvalIdempotencyKey(input.approvalId, input.executionId),
  };
}

export function serializeApprovalPayload(payload: ApprovalNotificationPayload): string {
  return JSON.stringify(payload);
}

/**
 * Outbound policy for notification delivery: the target is the owner's own
 * endpoint (no tool allowlist), but the private space and the metadata service
 * stay closed, and every redirect is re-validated.
 */
export function approvalNotificationPolicy(
  env: Record<string, string | undefined> = process.env,
): HttpPolicy {
  // The notification POST is allowed even under the secure write default:
  // the destination is the OWNER's configured endpoint (never model output),
  // the request is signed and carries a stable idempotency key, and the
  // address/redirect guards below still run on every delivery.
  return { ...httpPolicyFromEnv(env), allowlist: [], allowWriteMethods: true };
}

export function notificationHeaders(
  signature: string,
  idempotencyKey: string,
): Record<string, string> {
  return {
    "content-type": "application/json",
    "user-agent": "agentai-er/1.0 (approval-notification)",
    "x-agentai-er-event": NOTIFICATION_EVENT,
    "x-agentai-er-idempotency-key": idempotencyKey,
    "x-agentai-er-signature": signature,
  };
}

export interface DeliveryOutcome {
  ok: boolean;
  status?: number;
  /** Coded reason for the audit trail (never a credential). */
  error?: string;
}

/**
 * POST the payload to the configured endpoint through the SSRF guard.
 * Never throws: a delivery problem is data for the audit trail, not a failure
 * that could corrupt the run.
 */
export async function deliverApprovalWebhook(
  input: {
    url: string;
    body: string;
    signature: string;
    idempotencyKey: string;
    timeoutMs?: number;
  },
  deps: { policy?: HttpPolicy } = {},
): Promise<DeliveryOutcome> {
  try {
    const response = await guardedHttpRequest(
      input.url,
      {
        method: "POST",
        headers: notificationHeaders(input.signature, input.idempotencyKey),
        body: input.body,
        timeoutMs: input.timeoutMs ?? 15_000,
      },
      deps.policy ?? approvalNotificationPolicy(),
    );
    if (!response.ok) {
      return { ok: false, status: response.status, error: `HTTP_${response.status}` };
    }
    return { ok: true, status: response.status };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message.slice(0, 300) };
  }
}
