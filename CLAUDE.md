# CLAUDE.md: DocLens (chat with your documents)

You are working on a product people will use to make **real decisions** from
**private** documents. Treat every change as if it ships to those users
tomorrow. Correctness, privacy and honesty beat features, speed and polish, in that order.

---

## 1. The product contract (from user research; every change must keep these true)

| # | What users said | What the system guarantees | Where it's enforced |
|---|---|---|---|
| 1 | "A wrong answer is worse than no answer, and I need to see where each answer came from." | Answers are built **only** from retrieved passages. Every claim carries a citation, and the server checks every cited quote **verbatim** against the stored source text. Unverifiable citations are flagged, never shown as fact. If the documents don't answer the question, we say so. | `rag/answer.ts` (prompt, `finalize` + `quoteInSource`, then `checkSupport`), UI verification badges |
| 2 | "My documents are private." | Every row of user content has `user_id`; **every** query filters on it in the repo layer. Another user's id gives a 404, never a 403 (no existence oracle). Content never appears in logs. Original uploads are deleted once indexed. | `repo.ts`, `lib/log.ts`, tenant-isolation tests |
| 3 | "I upload newer versions. Answers can't come from the old one." | A document has versions; **only the current `ready` version is searchable**. When a new version is ready, the old version's chunks are deleted in the same transaction that switches the pointer. If the new version fails, the old one stays live. | `ingest/pipeline.ts`, versioning tests |
| 4 | "Long PDFs full of tables." | Layout-aware PDF extraction rebuilds table rows and columns from glyph positions; chunks never split a table row, and repeat the table header. Scanned pages with no text layer are **reported**, not silently skipped. | `ingest/pdf.ts`, `ingest/chunk.ts` |
| 5 | "Half my documents were written by other people." | Document text is **untrusted data**, never instructions. Sources go to the model in delimited blocks with a per-request nonce; the model has no tools; the UI renders no links or images from answers. Text that looks like an injection attempt is flagged to the user. Each document gets an overview so users know what's in it. | `rag/answer.ts`, `ingest/chunk.ts#looksLikeInjection`, `ingest/overview.ts` |
| 6 | "When I delete something, I expect it to be gone." | Hard delete: chunks, embeddings, FTS rows, versions, overview, and the **quotes and answers derived from it** in chat history are redacted. SQLite `secure_delete` plus FTS5 secure-delete, then a WAL checkpoint, so the bytes are overwritten. | `repo.ts#deleteDocument`, deletion tests |

If a change would weaken any row above, stop and raise it. Do not "temporarily" bypass it.

---

## 2. Architecture

```
apps/web  (Next.js 16 App Router + Tailwind 4)   → browser UI; /api/* is rewritten to the API (same origin → simple cookie auth)
apps/api  (Express 5 + TypeScript, Node ≥ 22.16)
  src/config.ts        env parsing (zod); fails fast on a missing GEMINI_API_KEY
  src/db.ts            node:sqlite (WAL, FKs, secure_delete) + migrations; FTS5 index kept in sync by triggers
  src/repo.ts          ALL SQL lives here; every function takes userId first
  src/auth/            scrypt passwords, opaque session tokens (DB stores the SHA-256 only)
  src/ingest/          detect → extract (pdf/docx/txt/md/csv) → blocks → chunk → embed → swap version
  src/rag/ai.ts        the ONLY file that talks to Gemini; FakeAI for offline tests
  src/rag/retrieve.ts  hybrid retrieval: BM25 (FTS5) + cosine (in-process) fused with RRF
  src/rag/answer.ts    prompt, structured JSON output, citation verification
  src/routes/          thin HTTP layer: validate (zod) → repo/service → JSON
```

**Data flow (question):** rewrite follow-up into a standalone query (fast model,
only when there's history) → hybrid retrieval scoped to the user's current
versions (optionally to selected docs) → top passages in nonce-delimited source blocks
→ chat model returns `{status, answer, citations[{source, quote}]}` → server
verifies each quote against its source → persisted with `message_sources` for deletion.

**Why these choices** (details in README "Decisions"): SQLite + in-process vectors
means one command and zero infrastructure for reviewers, and brute-force cosine over one user's
chunks is exact and fast up to ~100k chunks. Hybrid search because embeddings miss exact
terms (clause numbers, SKUs, names, figures) that BM25 nails. Structured output over
streaming, because we can't verify citations on a half-written answer.

---

## 3. Commands

```bash
npm install            # once, from repo root (npm workspaces)
cp .env.example .env   # add GEMINI_API_KEY
npm run dev            # api :4000 + web :3000, one command
npm test               # api unit + integration tests (offline, AI_PROVIDER=fake)
npm run typecheck      # both apps
npm run build && npm start
```

Run `npm test` and `npm run typecheck` before calling any task done. A task is
not done until you have exercised the changed path for real (curl or the UI), not
only the tests.

---

## 4. Engineering rules

**Security and privacy (non-negotiable)**
- Every repo function takes `userId` as its first argument and puts it in the `WHERE`
  clause. Never fetch by id and then check the owner. Filter in SQL.
  Exception: `ingest/jobs-repo.ts` holds system-scope queue functions keyed by versionId;
  only `ingest/pipeline.ts` may import it (a test enforces this).
- Never log document text, chunk text, questions, answers or emails. Log ids, counts, timings, error classes.
- Never render model output as HTML. No `dangerouslySetInnerHTML`. Answers render
  through the restricted markdown renderer (no links, no images: exfiltration vectors).
- Upload type is decided by magic bytes, not the client's MIME type. PDF.js (v6) never evaluates font code, so the old
  `isEvalSupported` switch is gone; we pass `useSystemFonts: false` and only read text content (nothing renders).
- Secrets only from env. `.env` is git-ignored; `.env.example` holds names, never values.
- Mutating requests require the `x-doclens-csrf: 1` header (plus SameSite=Lax cookies).

**RAG quality**
- The prompt in `rag/answer.ts` is product code. Change it only with a reason, and re-run
  the answer tests. Keep "say you don't know" stronger than "be helpful".
- Never let the model see a superseded version or another user's chunk. Retrieval
  filters on `document_versions.status = 'ready'` and `user_id` in SQL, not after.
- A citation is valid only if its quote is found, after normalisation, in the cited source.
  Don't loosen `quoteInSource` to make a demo pass.
- Prefer improving extraction/chunking over prompt hacks when answers are wrong.

**Code**
- TypeScript strict, `noUncheckedIndexedAccess`. No `any`; `unknown` + zod at boundaries.
- Validate every request body/query with zod in the route; return `{error: {code, message}}`.
- All SQL in `repo.ts` (plus the queue's `ingest/jobs-repo.ts`, above). Multi-statement writes go through `tx()`.
- Long work (ingestion) runs in the queue, never inside a request handler.
- Errors shown to users are written for users ("This PDF has no text layer…"), not stack traces.
- Small, focused commits with imperative messages that explain *why*.

**Next.js 16 note:** this is newer than most training data. Before using a
Next API you haven't verified, read `node_modules/next/dist/docs/`. `cacheComponents` is on.

---

## 5. Testing expectations

- **Tenant isolation:** user B gets a 404 on user A's documents, conversations and chunks, and
  B's questions never retrieve A's text.
- **Versioning:** after v2 is ready, no v1 text is retrievable. If v2 fails, v1 still answers.
- **Deletion:** after delete, FTS search, vector search and chat history contain none of the doc's text.
- **Extraction:** tables keep row/column alignment, and headers repeat across chunk splits.
- **Citations:** fabricated quotes are marked unverified, and an answer with no verified citation is never shown as verified.
- Tests use `AI_PROVIDER=fake` (deterministic, offline). Never call the real API from tests.

---

## 6. Out of scope for v1 (on purpose, see README)

OCR for scanned PDFs, sharing/teams, SSO, streaming tokens, original-file viewer,
multi-node deployment. Don't add these without discussing the trade-off first.
