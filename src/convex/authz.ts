import { getAuthUserId } from "@convex-dev/auth/server";
import type { Auth } from "convex/server";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { ActionCtx, QueryCtx } from "./_generated/server";
import { internalQuery } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";

/**
 * Server-side authorization.
 *
 * The client is NEVER a trusted source of identity or ownership: `userId` is
 * always resolved with `getAuthUserId(ctx)` and every resource access is
 * checked against the authenticated user.
 *
 * Anonymous accounts are refused as well: an `isAnonymous` user row (a guest
 * session minted before the guest provider was removed) is not an identity.
 *
 * Error codes (surfaced to the UI, safe for the client):
 *   AUTH_REQUIRED  – no authenticated (non-guest) user
 *   NOT_FOUND      – resource missing OR owned by another user (identical
 *                    answer on purpose: it never confirms that another user's
 *                    resource exists, so IDs cannot be enumerated)
 */

export type AuthzCode = "AUTH_REQUIRED" | "NOT_FOUND";

export class AuthzError extends Error {
  code: AuthzCode;
  constructor(code: AuthzCode, message: string) {
    super(`${code}:${message}`);
    this.code = code;
    this.name = "AuthzError";
  }
}

/**
 * Anything that carries an auth identity: queries, mutations AND actions.
 * (Only identity is needed here, so actions — which have no db — qualify too.)
 */
export type AuthCtx = { auth: Auth };

/** Pure rule: an `isAnonymous` user row is NOT an authenticated account. */
export function isAnonymousAccountDoc(
  user: { isAnonymous?: boolean } | null | undefined,
): boolean {
  return user?.isAnonymous === true;
}

/**
 * Internal probe for action entry points (actions have no direct db access).
 * Read-only, owner-agnostic: it only answers whether ONE user row is a guest
 * account, and never returns any user data.
 */
export const isAnonymousAccount = internalQuery({
  args: { userId: v.string() },
  handler: async (ctx, args): Promise<boolean> => {
    let normalized: Id<"users"> | null = null;
    try {
      normalized = ctx.db.normalizeId("users", args.userId);
    } catch {
      return false;
    }
    if (!normalized) return false;
    return isAnonymousAccountDoc(await ctx.db.get(normalized));
  },
});

/**
 * Refuse identities that belong to an ANONYMOUS account row.
 *
 * The guest provider has been removed from the deployment, but a session that
 * was minted while it existed could still be replayed. An `isAnonymous` user is
 * not an authenticated identity, so it is treated exactly like "no session" at
 * every entry point: queries/mutations resolve the row directly, actions (which
 * have no db) resolve it through the internal probe above. If neither mechanism
 * is available (a bare unit-test context) the session itself stays the only
 * authority — identity fields are still never taken from the payload.
 */
async function assertAccountIdentity(ctx: AuthCtx, userId: Id<"users">): Promise<void> {
  const db = (ctx as unknown as { db?: QueryCtx["db"] }).db;
  if (db && typeof db.normalizeId === "function") {
    let normalized: Id<"users"> | null = null;
    try {
      normalized = db.normalizeId("users", userId);
    } catch {
      return; // subject is not a document id at all — nothing to load
    }
    if (!normalized) return;
    if (isAnonymousAccountDoc(await db.get(normalized))) {
      throw new AuthzError("AUTH_REQUIRED", "Sign in to continue.");
    }
    return;
  }

  const runQuery = (ctx as unknown as { runQuery?: unknown }).runQuery;
  if (typeof runQuery === "function") {
    const guest = await (ctx as ActionCtx).runQuery(internal.authz.isAnonymousAccount, {
      userId: String(userId),
    });
    if (guest) throw new AuthzError("AUTH_REQUIRED", "Sign in to continue.");
  }
}

/** Resolve the authenticated user id, or throw AUTH_REQUIRED. */
export async function requireUserId(ctx: AuthCtx): Promise<Id<"users">> {
  const userId = await getAuthUserId(ctx);
  if (!userId) throw new AuthzError("AUTH_REQUIRED", "Sign in to continue.");
  await assertAccountIdentity(ctx, userId);
  return userId;
}

/** True when `ownerId` (as stored) belongs to the authenticated user. */
export function isOwned(ownerId: string | undefined | null, userId: Id<"users">): boolean {
  return !!ownerId && String(ownerId) === String(userId);
}

function denied(resource: string): never {
  throw new AuthzError("NOT_FOUND", `${resource} not found.`);
}

/** Load an agent the caller is allowed to see, else throw NOT_FOUND. */
export async function requireOwnedAgent(
  ctx: QueryCtx,
  agentId: Id<"agents">,
): Promise<Doc<"agents">> {
  const userId = await requireUserId(ctx);
  const agent = await ctx.db.get(agentId);
  if (!agent || !isOwned(agent.userId, userId)) denied("Agent");
  return agent;
}

/** Ownership probe used by read endpoints that return null instead of throwing. */
export async function ownsAgent(ctx: QueryCtx, agentId: Id<"agents">): Promise<boolean> {
  const userId = await getAuthUserId(ctx);
  if (!userId) return false;
  const agent = await ctx.db.get(agentId);
  return !!agent && isOwned(agent.userId, userId);
}

/** Load an execution the caller owns (execution.userId is authoritative). */
export async function requireOwnedExecution(
  ctx: QueryCtx,
  executionId: Id<"executions">,
): Promise<Doc<"executions">> {
  const userId = await requireUserId(ctx);
  const execution = await ctx.db.get(executionId);
  if (!execution || !isOwned(execution.userId, userId)) denied("Execution");
  return execution;
}

/** Load a knowledge document the caller owns (via its agent). */
export async function requireOwnedDocument(
  ctx: QueryCtx,
  documentId: Id<"knowledgeDocuments">,
): Promise<Doc<"knowledgeDocuments">> {
  const userId = await requireUserId(ctx);
  const doc = await ctx.db.get(documentId);
  if (!doc) denied("Document");
  const agent = await ctx.db.get(doc.agentId);
  if (!agent || !isOwned(agent.userId, userId) || !isOwned(doc.userId, userId)) {
    denied("Document");
  }
  return doc;
}

/** Load an evaluation case the caller owns (via its agent). */
export async function requireOwnedEvaluation(
  ctx: QueryCtx,
  evaluationId: Id<"evaluations">,
): Promise<Doc<"evaluations">> {
  const userId = await requireUserId(ctx);
  const evaluation = await ctx.db.get(evaluationId);
  if (!evaluation) denied("Evaluation case");
  const agent = await ctx.db.get(evaluation.agentId);
  if (!agent || !isOwned(agent.userId, userId)) denied("Evaluation case");
  return evaluation;
}

/** Load an approval the caller owns (execution → agent → user). */
export async function requireOwnedApproval(
  ctx: QueryCtx,
  approvalId: Id<"approvals">,
): Promise<Doc<"approvals">> {
  const approval = await ctx.db.get(approvalId);
  if (!approval) denied("Approval");
  await requireOwnedExecution(ctx, approval.executionId);
  return approval;
}

/** Load an execution step the caller owns (step → execution → user). */
export async function requireOwnedStep(
  ctx: QueryCtx,
  stepId: Id<"executionSteps">,
): Promise<Doc<"executionSteps">> {
  const step = await ctx.db.get(stepId);
  if (!step) denied("Execution step");
  await requireOwnedExecution(ctx, step.executionId);
  return step;
}
