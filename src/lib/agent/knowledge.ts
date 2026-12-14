// ── AgentAIer engine: Knowledge retrieval primitives ─────────────────────────
// Real, deterministic retrieval pipeline:
//   extract text → chunk → local embedding (hashed term-frequency vectors)
//   → cosine retrieval → context injection.
//
// TRUTHFUL TERMINOLOGY: this is LOCAL / BASIC vector retrieval, not production
// semantic embedding. Vectors are deterministic hashed TF/bigram counts, so
// retrieval is lexical, not semantic: it finds chunks that share vocabulary
// with the query. Swapping in a provider embedding only requires replacing
// embedText() — the schema, retrieval and runtime stay untouched.

export interface KnowledgeChunk {
  index: number;
  text: string;
  vector: number[];
}

export interface KnowledgeDocument {
  id: string;
  name: string;
  agentId?: string;
  mimeType: string;
  size: number;
  status: "ready" | "processing" | "failed";
  chunkCount: number;
  createdAt: number;
}

export interface KnowledgeSearchResult {
  documentId: string;
  documentName: string;
  chunkIndex: number;
  score: number;
  text: string;
}

const CHUNK_SIZE = 900; // characters
const CHUNK_OVERLAP = 150;
export const EMBEDDING_DIM = 256;

/** Extract readable text from a file. PDFs are explicitly not extracted here
 *  (browser-side PDF parsing is not wired in this build) — see LIMITATIONS. */
export function extractTextFromFile(file: { name: string; text: string }): string {
  const lower = file.name.toLowerCase();
  if (lower.endsWith(".pdf")) {
    // Caller surfaces a clear "PDF not supported yet" message — no silent fake.
    throw new Error(
      "PDF extraction is not supported in this deployment yet. Upload .txt, .md or .csv files.",
    );
  }
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) {
    return file.text
      .replace(/```[\s\S]*?```/g, "")
      .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/[#*_>`~]/g, "");
  }
  return file.text;
}

export function chunkText(text: string): string[] {
  const clean = text.replace(/\r\n/g, "\n").trim();
  if (!clean) return [];
  const chunks: string[] = [];
  let start = 0;
  while (start < clean.length) {
    let end = Math.min(start + CHUNK_SIZE, clean.length);
    if (end < clean.length) {
      // Prefer breaking at paragraph/sentence boundaries
      const slice = clean.slice(start, end);
      const brk = Math.max(slice.lastIndexOf("\n\n"), slice.lastIndexOf(". "));
      if (brk > CHUNK_SIZE / 2) end = start + brk + 1;
    }
    chunks.push(clean.slice(start, end).trim());
    start = end - CHUNK_OVERLAP;
    if (start < 0) start = 0;
    if (end >= clean.length) break;
  }
  return chunks.filter((c) => c.length > 0);
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9àèéìòù\s]/gi, " ")
    .split(/\s+/)
    .filter((t) => t.length > 1);
}

function hash(token: string): number {
  let h = 2166136261;
  for (let i = 0; i < token.length; i++) {
    h ^= token.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h) % EMBEDDING_DIM;
}

/**
 * Deterministic LOCAL embedding: hashed term-frequency + bigram counts, L2
 * normalized (dimension EMBEDDING_DIM). Lexical, not semantic — see the header.
 * A provider embedding can replace this without touching retrieval or runtime.
 */
export function embedText(text: string): number[] {
  const vec = new Array<number>(EMBEDDING_DIM).fill(0);
  const tokens = tokenize(text);
  for (const token of tokens) {
    vec[hash(token)] += 1;
    // light bigram signal for short queries
  }
  for (let i = 1; i < tokens.length; i++) {
    vec[hash(`${tokens[i - 1]}_${tokens[i]}`)] += 0.5;
  }
  const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0));
  return norm > 0 ? vec.map((v) => v / norm) : vec;
}

export function buildIndex(docId: string, docName: string, chunks: string[]): KnowledgeChunk[] {
  return chunks.map((text, index) => ({
    index,
    text,
    vector: embedText(text),
  }));
}

export function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
  }
  return dot; // both normalized
}

export interface IndexedDocument {
  id: string;
  name: string;
  chunks: KnowledgeChunk[];
}

/** Retrieve the top-k relevant chunks across an indexed corpus. */
export function retrieve(
  query: string,
  documents: IndexedDocument[],
  topK = 4,
  minScore = 0.02,
): KnowledgeSearchResult[] {
  const qv = embedText(query);
  const scored: KnowledgeSearchResult[] = [];
  for (const doc of documents) {
    for (const chunk of doc.chunks) {
      const score = cosineSimilarity(qv, chunk.vector);
      if (score >= minScore) {
        scored.push({
          documentId: doc.id,
          documentName: doc.name,
          chunkIndex: chunk.index,
          score,
          text: chunk.text,
        });
      }
    }
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, topK);
}

/** Format retrieved chunks for prompt injection. */
export function formatContext(results: KnowledgeSearchResult[]): string {
  if (results.length === 0) return "";
  const blocks = results.map(
    (r, i) => `[${i + 1}] From "${r.documentName}" (relevance ${(r.score * 100).toFixed(0)}%):\n${r.text}`,
  );
  return `Relevant knowledge (retrieved from the agent's documents):\n\n${blocks.join("\n\n")}`;
}
