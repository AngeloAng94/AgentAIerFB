import { v } from "convex/values";
import { query, mutation, action, internalMutation } from "./_generated/server";
import { api, internal } from "./_generated/api";
import { getAuthUserId } from "@convex-dev/auth/server";
import { isOwned, requireOwnedAgent, requireOwnedEvaluation } from "./authz";

/**
 * Evaluation layer — DETERMINISTIC / RULE-BASED.
 *
 * `run` compares the agent output against the expected behaviour with a
 * literal phrase match (every expected phrase, split on , ; newline, must
 * appear in the actual output). It is NOT an LLM-as-a-judge semantic
 * evaluation; the UI labels it as deterministic.
 *
 * Every case is scoped to the owner of its agent.
 */

/** Create an evaluation case for one of the caller's agents. */
export const create = mutation({
  args: {
    agentId: v.id("agents"),
    name: v.string(),
    input: v.string(),
    expectedBehavior: v.string(),
  },
  handler: async (ctx, args) => {
    await requireOwnedAgent(ctx, args.agentId);
    return await ctx.db.insert("evaluations", {
      agentId: args.agentId,
      name: args.name,
      input: args.input,
      expectedBehavior: args.expectedBehavior,
      createdAt: Date.now(),
    });
  },
});

/** Delete an evaluation case. */
export const remove = mutation({
  args: { evaluationId: v.id("evaluations") },
  handler: async (ctx, args) => {
    const evaluation = await requireOwnedEvaluation(ctx, args.evaluationId);
    await ctx.db.delete(evaluation._id);
  },
});

/** List evaluation cases for an agent. */
export const listByAgent = query({
  args: { agentId: v.id("agents") },
  handler: async (ctx, args) => {
    await requireOwnedAgent(ctx, args.agentId);
    return await ctx.db
      .query("evaluations")
      .withIndex("by_agent", (q) => q.eq("agentId", args.agentId))
      .order("desc")
      .collect();
  },
});

/**
 * Run one evaluation case through the agent (Demo or Live, per settings).
 * Deterministic check — no LLM judging.
 */
export const run = action({
  args: { evaluationId: v.id("evaluations") },
  handler: async (ctx, args) => {
    const evaluation = (await ctx.runQuery(api.evaluations.getOne, {
      evaluationId: args.evaluationId,
    })) as Record<string, unknown> | null;
    if (!evaluation) throw new Error("Evaluation case not found.");

    // Execute through the same runtime used by the Test Lab
    const result = (await ctx.runAction(api.runtime.executeAgent, {
      agentId: evaluation.agentId as never,
      input: String(evaluation.input),
    })) as unknown as Record<string, unknown>;

    const actual = String(result.finalOutput || "");
    // Deterministic rule: every expected phrase must appear in the output.
    const expected = String(evaluation.expectedBehavior).trim().toLowerCase();
    const phrases = expected
      .split(/[,;\n]/)
      .map((s) => s.trim())
      .filter((s) => s.length > 1);
    const passed =
      phrases.length === 0
        ? actual.length > 0
        : phrases.every((phrase) => actual.toLowerCase().includes(phrase));

    await ctx.runMutation(internal.evaluations.recordResult, {
      evaluationId: args.evaluationId,
      passed,
      actual: actual.slice(0, 2000),
    });

    return { passed, actual, status: result.status, mode: result.mode };
  },
});

/** Read one case (returns null unless the caller owns its agent). */
export const getOne = query({
  args: { evaluationId: v.id("evaluations") },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const evaluation = await ctx.db.get(args.evaluationId);
    if (!evaluation) return null;
    const agent = await ctx.db.get(evaluation.agentId);
    if (!agent || !isOwned(agent.userId, userId)) return null;
    return evaluation;
  },
});

/**
 * Persist an evaluation result.
 *
 * INTERNAL ONLY (audit §12A): the result of an evaluation is authoritative — it
 * is produced by `evaluations.run`, which really executes the agent. A client
 * therefore cannot forge a `pass`, and the write path is not part of the public
 * API. The row is still re-checked against its owner before it is written.
 */
export const recordResult = internalMutation({
  args: {
    evaluationId: v.id("evaluations"),
    passed: v.boolean(),
    actual: v.string(),
  },
  handler: async (ctx, args) => {
    await requireOwnedEvaluation(ctx, args.evaluationId);
    await ctx.db.patch(args.evaluationId, {
      status: args.passed ? "pass" : "fail",
      lastResult: { at: Date.now(), actual: args.actual, passed: args.passed },
    });
  },
});
