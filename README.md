# DocLens: chat with your documents

Sign up, upload contracts, policies, manuals and reports, and ask questions in plain
language. Every answer quotes its sources, and the server checks each quote **word for
word** against the stored text before it calls the answer verified. If your documents
don't answer the question, DocLens says so.

## Run it

```bash
npm install
cp .env.example .env      # set GEMINI_API_KEY (https://aistudio.google.com/apikey)
npm run dev               # API on :4000, web on :3000 → open http://localhost:3000
```

Needs Node ≥ 22.16 (for the built-in `node:sqlite` with FTS5). There's no database server, vector
store or Docker. A preflight check (`scripts/preflight.mjs`) stops with a plain-English fix
if Node is too old, `.env` or the key is missing, or dependencies aren't installed.

```bash
npm test                  # API + web tests, fully offline (AI_PROVIDER=fake), no key needed
npm run typecheck         # both apps
npm run lint              # type-aware strict ESLint (API) + Next lint (web)
npm run build && npm start
```

CI (`.github/workflows/ci.yml`) runs exactly that gate on every push and PR, on Node
22.16.0 (the minimum) and 24, plus a production dependency audit. CI holds no model key.

Models (all configurable in `.env`): `gemini-3.6-flash` writes answers (`gemini-3.8-flash` is stronger but needs a paid-tier quota),
`gemini-3.5-flash-lite` rewrites follow-up questions, checks that citations support their
claims, and writes document overviews, and
`gemini-embedding-2` makes 768-dimension embeddings.

### Measuring answer quality

```bash
npm run eval -- --delay=4000   # real Gemini; golden set of 19 questions → docs/eval.md
```

Kept out of `npm test` because it calls the real model. It checks retrieval recall@12,
answer accuracy on key facts, correct refusals for questions the documents can't answer,
citation-verified and claim-supported rates, and leaks of stale-version or
prompt-injected content. A run where any question errors is invalid and publishes no
scores.

**Status:** no complete run yet. The free-tier key used during the build ran out of
quota partway through. In the partial run, 13 of the 14 questions that ran passed. The
one failure was withheld as unverified, not shown as a wrong fact. In an earlier
attempt, retrieval found the evidence passage for 15 of 15 answerable questions. The
details, including the likely cause of the failure, are in [`docs/eval.md`](docs/eval.md).

## How it works

```
apps/web  Next.js 16 + Tailwind 4   /api/* is proxied to the API (same origin, simple cookie auth)
apps/api  Express 5 + TypeScript    node:sqlite (WAL, FTS5, secure_delete); all SQL in repo.ts
```

**Ingest.** Runs in a crash-safe queue, never inside a request.
1. Detect the file type from its magic bytes, not the extension or the browser's MIME type.
2. Extract PDF, DOCX, TXT, MD or CSV into headings, paragraphs and tables. PDFs are read
   layout-aware: table rows and columns are rebuilt from glyph positions, two-column pages
   are read column by column, and running headers and footers are removed.
3. Split into chunks of about 1,500 characters. A chunk never splits a table row, and every
   chunk of a table repeats its header row.
4. Embed the chunks and write a short overview of the document.
5. In **one transaction**, make the new version live and delete the old version's chunks.
   If the new version fails, the old one stays live.
6. Delete the uploaded original.

**Ask.**
1. If there's chat history, the fast model rewrites the follow-up as a standalone question.
2. Hybrid retrieval over the user's own **current, ready** versions, filtered in SQL:
   BM25 (FTS5) and exact cosine similarity, fused with Reciprocal Rank Fusion (k = 60,
   40 candidates from each side).
3. The top passages go to the model inside source blocks delimited by a random
   per-request nonce. The model has no tools.
4. The model returns JSON: `{status, answer, citations[{source, quote}]}`.
5. The server checks every quote against its source (`finalize` → `quoteInSource` in
   `rag/answer.ts`). Quotes that don't match are flagged.
6. A quote can exist and still not support the sentence citing it. So the fast model then
   judges each cited sentence against its verified quotes only (`checkSupport`): no
   document, question or history, with claims and quotes in nonce-delimited blocks. A
   citation judged unsupported is shown as "Doesn't back claim". If the check fails, the
   answer falls back to the quote check alone and is never labelled as support-checked.
7. If **no** citation is both found and not judged unsupported, the whole answer is marked
   **unverified** and never shown as fact.

## Decisions and trade-offs

| Decision | Why | What it costs |
|---|---|---|
| SQLite + exact in-memory cosine search | One command and nothing to install. Brute-force cosine over one user's chunks is exact and fast up to about 100k chunks. | Single node only. To scale: sqlite-vec or pgvector. |
| Hybrid BM25 + vectors | Embeddings miss exact terms (clause numbers, SKUs, names, figures). BM25 catches them. | Two retrieval paths to tune. |
| Whole JSON answers, no streaming | We can't verify citations on a half-written answer. | Users wait for the full answer. |
| Server checks every quote | "A wrong answer is worse than no answer." The model saying it cited something isn't proof. | A correct answer is marked unverified when the model paraphrases instead of quoting. (Extraction quirks such as split words are tolerated, but a changed number never is.) We accept that over false confidence. |
| Layout-aware PDF extraction | Plain text extraction flattens tables into a jumble of numbers, and the wrong figure gets matched to the wrong row. | Heuristic: unusual layouts can still confuse it. |
| Atomic version swap | Answers can never come from a superseded version, and a failed upload never takes a document offline. | Each new version is re-embedded in full. |
| Hard delete with `secure_delete`, FTS5 secure-delete and a WAL checkpoint | "When I delete something, I expect it to be gone," including the quotes and answers in chat history that came from it. | Slower deletes, and no undo. |
| 404, never 403, for other users' resources | A 403 would confirm that the resource exists. | None. |
| Originals deleted after indexing | Less private data kept on disk. | No viewer for the original file. |

## The decision I'd defend hardest

**The server checks every citation, and gives up streaming to do it.** Every RAG demo
streams, and streaming feels faster. But our users said a wrong answer is worse than none,
and a model saying "[1]" proves nothing. DocLens makes the model hand back a verbatim quote
for each claim, looks for that quote in the stored passage, and only then shows the
answer, with a Verified or Not verified badge on every source. A changed figure never
passes. An answer with no verifiable source is still shown, so the user can see what the
model said, but it's fenced off and labelled "Unverified" under a warning. It's never shown
the way a verified answer is. That costs a
couple of seconds of waiting. In return, the user can tell an answer they can act on from
one they need to check.

## What we chose not to build, and why

- **OCR for scanned PDFs.** Scanned pages are *reported* to the user, not silently skipped.
  OCR errors would undermine word-for-word citation checking.
- **Sharing, teams and SSO.** Private by default comes first. Sharing changes the whole
  access-control model and deserves its own design.
- **Streaming tokens.** It can't coexist with checking citations before an answer is shown.
- **An original-file viewer.** We don't keep originals (see above).
- **Multi-node deployment.** SQLite and in-memory vectors are deliberately single-node.
- **A reranker.** A cross-encoder or LLM reranker reorders retrieved passages, so it only
  helps when the right passage is retrieved but ranked too low to be used. The eval
  measures exactly that (recall@12), and in the runs so far it found the evidence passage for
  15 of 15 answerable questions (see [`docs/eval.md`](docs/eval.md)). A reranker would add a
  model call and latency per question to fix a problem we haven't observed. If recall drops on real documents, it's the
  next lever.

## Biggest risks

1. **Extraction errors turn into wrong answers that still pass verification.**
   Verification proves a quote is in the text *we extracted*, not that we extracted it
   correctly. A misread table produces a "verified" wrong figure. This is why we invest in
   extraction and its tests.
2. **A verified quote proves the source says it, not that the sentence citing it follows from it.**
   Verification is existence, not entailment: the model could cite a real quote that doesn't
   support its claim. A second, model-based check now judges each cited sentence against its
   quotes and flags unsupported ones ("Doesn't back claim"), and every substantive sentence
   with no citation is flagged "no source". The checker is itself a model with an error
   rate, so it can only *withhold* trust, never grant it: a quote it calls supporting must
   still pass the deterministic word-for-word check. It costs one extra fast-model call per
   answer. When it can't run, the citation reads as unchecked, never as passed.
3. **Prompt injection in uploaded documents.** Delimiters, no tools, no links or images
   in answers, and a warning flag reduce the risk but don't remove it. The injection
   detector is regex-only, and hidden or white text in PDFs isn't detected yet.
4. **Retrieval misses.** If the right passage doesn't make the top results, the honest
   answer is "not found" even though the information is in the document.
5. **Third-party model data handling.** Passages and questions go to the Gemini API, and
   how Google retains them depends on the API key's tier. Production use needs a paid
   tier with no training on inputs.
6. **Scale.** v1 is deliberately single-node, and four things live in one process: the
   ingestion queue (crash-safe through staged files, but not shared), the per-user vector
   cache (an LRU bounded by `VECTOR_CACHE_MB`, rebuilt for that user on every change), the
   cache-invalidation generation counters, and the rate limiters. To scale out: Postgres +
   pgvector (or sqlite-vec) for ANN search with incremental updates instead of reloads, a
   job queue (e.g. BullMQ/Redis) feeding separate extraction workers, and a Redis-backed
   rate limiter. int8-quantised vectors would cut cache memory by 4× first.

## AI setup

- **[`CLAUDE.md`](CLAUDE.md)** is the main instruction file. It maps each user quote from
  the brief to a guarantee and to the file that enforces it, ranks priorities
  (correctness, privacy and honesty before features), and sets engineering rules and a
  definition of done: tests and typecheck pass, *and* the changed path is exercised for real.
- Claude Code wrote most of the code. Tests run offline against a deterministic fake AI
  provider, so they never call the real API.
- Several Claude Code sessions worked in parallel, each owning a set of files (API, web,
  tooling). One session acted as reviewer: it re-ran the full gate on every hand-off,
  verified claims against the code rather than taking reports on trust, and committed in
  focused commits that each typecheck on their own. The gate itself (strict
  typecheck, type-aware lint, offline tests, build) is what keeps AI output honest. The
  type-aware linter alone found two real bugs on its first run, including DOCX text
  `&constructor;` being indexed as "function Object() { [native code] }".

### Where the AI was wrong, and how it was caught

AI-written PDF extraction stripped running headers and footers by taking the first and
last two lines of every page, normalising digits to `#`, and removing any line that
repeated on most pages. On a short page, every line is a "first or last" line, so body
text such as "Body text unique to page 3 about topic 21" normalised to the same string on
every page and was **deleted without any warning**. That's exactly the silent data loss
the product promises against.

A test caught it: "strips running headers and footers" failed because page 3's text came
back empty. The fix only treats lines in the top or bottom 8% of the page (from
`page.view`) as possible headers or footers, so body text is never removed. The test now
guards against it.
