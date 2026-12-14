import { v } from "convex/values";
import { query, mutation, internalQuery } from "./_generated/server";
import { extractTextFromFile, chunkText, embedText } from "../lib/agent/knowledge";
import {
  requireOwnedAgent,
  requireOwnedDocument,
  requireUserId,
} from "./authz";

/**
 * Knowledge persistence pipeline:
 *   upload → extract text → chunk → local embedding (hashed TF) → store vectors.
 *
 * Retrieval is a LOCAL / BASIC vector lookup (cosine similarity over hashed
 * term-frequency vectors) — it is not production-grade semantic embedding.
 * See src/lib/agent/knowledge.ts; swapping embedText() for a provider would not
 * change retrieval, the runtime or the schema.
 *
 * Every operation is scoped to the owner of the agent the document belongs to.
 */

/** Upload a document: chunks + embeds it and stores everything. */
export const uploadDocument = mutation({
  args: {
    agentId: v.id("agents"),
    name: v.string(),
    mimeType: v.string(),
    size: v.number(),
    text: v.string(),
  },
  handler: async (ctx, args) => {
    const agent = await requireOwnedAgent(ctx, args.agentId);
    const userId = await requireUserId(ctx);
    const agentId = agent._id;

    let extracted: string;
    try {
      extracted = extractTextFromFile({ name: args.name, text: args.text });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Extraction failed";
      const docId = await ctx.db.insert("knowledgeDocuments", {
        agentId,
        userId: String(userId),
        name: args.name,
        mimeType: args.mimeType,
        size: args.size,
        status: "failed",
        error: message,
        chunkCount: 0,
        createdAt: Date.now(),
      });
      return { documentId: docId, status: "failed" as const, error: message };
    }

    const chunks = chunkText(extracted);
    if (chunks.length === 0) {
      const message = "No readable text content found in the file.";
      const docId = await ctx.db.insert("knowledgeDocuments", {
        agentId,
        userId: String(userId),
        name: args.name,
        mimeType: args.mimeType,
        size: args.size,
        status: "failed",
        error: message,
        chunkCount: 0,
        createdAt: Date.now(),
      });
      return { documentId: docId, status: "failed" as const, error: message };
    }

    const docId = await ctx.db.insert("knowledgeDocuments", {
      agentId,
      userId: String(userId),
      name: args.name,
      mimeType: args.mimeType,
      size: args.size,
      status: "ready",
      chunkCount: chunks.length,
      createdAt: Date.now(),
    });

    for (let i = 0; i < chunks.length; i++) {
      await ctx.db.insert("knowledgeChunks", {
        documentId: docId,
        agentId,
        index: i,
        text: chunks[i] as string,
        vector: embedText(chunks[i] as string),
      });
    }

    return { documentId: docId, status: "ready" as const, chunkCount: chunks.length };
  },
});

/** List documents for an agent (UI shows availability per document). */
export const listDocuments = query({
  args: { agentId: v.id("agents") },
  handler: async (ctx, args) => {
    await requireOwnedAgent(ctx, args.agentId);
    return await ctx.db
      .query("knowledgeDocuments")
      .withIndex("by_agent", (q) => q.eq("agentId", args.agentId))
      .order("desc")
      .collect();
  },
});

/** Availability summary for an agent (configured vs actually retrievable). */
export const availability = query({
  args: { agentId: v.id("agents") },
  handler: async (ctx, args) => {
    await requireOwnedAgent(ctx, args.agentId);
    const docs = await ctx.db
      .query("knowledgeDocuments")
      .withIndex("by_agent", (q) => q.eq("agentId", args.agentId))
      .collect();
    const ready = docs.filter((d) => d.status === "ready");
    return {
      documents: docs.length,
      retrievable: ready.length,
      chunks: ready.reduce((s, d) => s + d.chunkCount, 0),
    };
  },
});

/** Delete a document and its chunks. */
export const deleteDocument = mutation({
  args: { documentId: v.id("knowledgeDocuments") },
  handler: async (ctx, args) => {
    const doc = await requireOwnedDocument(ctx, args.documentId);
    const chunks = await ctx.db
      .query("knowledgeChunks")
      .withIndex("by_document", (q) => q.eq("documentId", doc._id))
      .collect();
    for (const chunk of chunks) {
      await ctx.db.delete(chunk._id);
    }
    await ctx.db.delete(doc._id);
  },
});

/**
 * Internal: full retrieval corpus for an agent (ready docs + their chunks with
 * vectors). Consumed by the runtime action via internal.knowledge.getCorpus.
 *
 * Ownership is always enforced: a session call inherits the caller's identity
 * (no `userId`); a deployment run has no session, so the runtime passes the
 * server-resolved owner from the verified API key and the agent must belong to
 * that owner. Internal only — never reachable from a client.
 */
export const getCorpus = internalQuery({
  args: { agentId: v.id("agents"), userId: v.optional(v.string()) },
  handler: async (ctx, args) => {
    if (args.userId) {
      const agent = await ctx.db.get(args.agentId);
      if (!agent || agent.userId !== args.userId) {
        throw new Error("NOT_FOUND:Agent not found.");
      }
    } else {
      await requireOwnedAgent(ctx, args.agentId);
    }
    const docs = await ctx.db
      .query("knowledgeDocuments")
      .withIndex("by_agent", (q) => q.eq("agentId", args.agentId))
      .collect();
    const ready = docs.filter((d) => d.status === "ready");
    const corpus = [];
    for (const doc of ready) {
      const chunks = await ctx.db
        .query("knowledgeChunks")
        .withIndex("by_document", (q) => q.eq("documentId", doc._id))
        .collect();
      corpus.push({
        _id: doc._id,
        name: doc.name,
        chunks: chunks
          .sort((a, b) => a.index - b.index)
          .map((c) => ({ index: c.index, text: c.text, vector: c.vector })),
      });
    }
    return corpus;
  },
});
