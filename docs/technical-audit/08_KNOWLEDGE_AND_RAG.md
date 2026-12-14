# 08 — Knowledge and RAG

Source: `src/lib/agent/knowledge.ts` (pure primitives) and `src/convex/knowledge.ts`
(persistence + upload), plus `runtimeContext.loadKnowledgeCorpus` (runtime
retrieval).

**Terminology is deliberate.** The implementation is **lexical / local vector
retrieval**, not semantic embedding. The file header states this explicitly:
"this is LOCAL / BASIC vector retrieval, not production semantic embedding …
retrieval is lexical, not semantic: it finds chunks that share vocabulary with the
query." Do not call it "semantic RAG".

## 1. Supported / unsupported file types

- **Supported:** `.txt`, `.csv`, and `.md`/`.markdown` (Markdown is lightly
  stripped of code fences, images, and link syntax).
- **Unsupported:** `.pdf` — `extractTextFromFile` throws
  `"PDF extraction is not supported in this deployment yet. Upload .txt, .md or
  .csv files."` There is no silent fake: the document is recorded as `failed`.

This is directly observable in the deployment data inspected during this audit:
the Document Analysis Assistant had **2** knowledge documents — 1 ready Markdown
(`…Cloud vs Private.md`, 32 chunks) and 1 failed PDF — with 32 `knowledgeChunks`.

## 2. The pipeline as implemented

```
document
  → extraction        extractTextFromFile(file)      (PDF refused; Markdown stripped)
  → chunking          chunkText(text)                 (900-char chunks, 150 overlap)
  → embedding         buildIndex → embedText(chunk)   (hashed term-frequency, dim 256)
  → storage           knowledgeChunks rows            (documentId, agentId, index, text, vector)
  → retrieval         retrieve(query, docs, topK=4, minScore=0.02)
  → context format    formatContext(results)
  → LLM injection     runtimeContext → messages
```

### Extraction (`extractTextFromFile`)

- `.pdf` → throws (refused).
- `.md`/`.markdown` → removes code fences, images, link targets, and formatting
  characters.
- everything else → returns `file.text` unchanged.

### Chunking (`chunkText`)

- `CHUNK_SIZE = 900` characters, `CHUNK_OVERLAP = 150`.
- Prefers a paragraph (`\n\n`) or sentence (`. `) boundary when it falls past the
  midpoint of the window.
- Filters out empty chunks.

### Embedding (`embedText`) — the exact algorithm

- Dimension `EMBEDDING_DIM = 256`.
- Tokenize: lowercase, strip non-alphanumeric, drop tokens of length ≤ 1.
- Hash each token to a dimension with an FNV-style hash
  (`h = 2166136261`, `h ^= charCode`, `h *= 16777619`, `mod 256`).
- Accumulate **term frequency**: `vec[hash(token)] += 1`.
- Add a light **bigram** signal: `vec[hash(a + "_" + b)] += 0.5`.
- L2-normalize the vector.

There is no neural network, no provider API, no semantic space — two chunks score
high only when they share the same hash buckets, i.e. overlap in vocabulary.

### Retrieval (`retrieve`)

- Query is embedded with the same `embedText`.
- `cosineSimilarity` is a dot product (both vectors are already L2-normalized).
- Chunks scoring `>= minScore (0.02)` are sorted descending and truncated to
  `topK = 4`.
- `formatContext` renders `[n] From "<documentName>" (relevance NN%):\n<text>`.

## 3. Storage and ownership

| Table | Fields | Ownership |
|---|---|---|
| `knowledgeDocuments` | `agentId`, `name`, `status` (`ready|processing|failed`), `chunkCount` | via the agent's `userId` |
| `knowledgeChunks` | `documentId`, `agentId`, `index`, `text`, `vector` | via `agentId` |

- `knowledge.uploadDocument`, `availability`, `listDocuments`, `deleteDocument` are
  the entry points; `requireOwnedDocument` / `requireOwnedAgent` gate access.
- The runtime loads the corpus for the execution's owner;
  `loadKnowledgeCorpus(ctx, agentId, ownerId, pinnedDocumentIds?)` optionally
  restricts to a deployment's pinned document ids.

## 4. Relationship to the AgentSpecification

- Knowledge is declared in the spec's `knowledge[]` entries
  (`{ id, name, type, description }`), with `type` one of `document|url|database|api`.
- The compiler attaches `retrievable: k.type === "document" || k.type === "url"` to
  each knowledge entry.
- Knowledge entries are **not** tools and carry no `toolId`. The registry gate
  (doc 07 §6) strips any invented tool reference that tries to model retrieval as
  a tool call.

## 5. Runtime retrieval and context injection

- The corpus is retrieved per run and the formatted context is injected into the
  message list before the model turn.
- A deployment pins `knowledgeDocumentIds`, so a deployed run retrieves from the
  pinned set rather than whatever the agent has at call time.

## 6. Limitations

- **Lexical, not semantic** — vocabulary overlap only; no synonyms, no cross-lingual
  matching, no reranking, no retrieval-quality evaluation (TD-04).
- **PDF unsupported** (TD-05).
- **Fixed parameters** — chunk size, top-k (4), min score (0.02), and dimension
  (256) are constants; there is no tuning surface.
- **No incremental re-index** documented — chunks are (re)built at upload.
- Swapping in a provider embedding requires replacing `embedText()` only; the
  schema, retrieval, and runtime stay unchanged (as the header notes). This is a
  foundation, not an implementation.
