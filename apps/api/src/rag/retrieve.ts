import type { DB } from "../db.js";
import * as repo from "../repo.js";
import type { AI } from "./ai.js";

/**
 * Hybrid retrieval.
 *
 * Embeddings are good at meaning ("can I end the contract early?" ↔
 * "termination for convenience") but weak at exact tokens: clause 14.2,
 * invoice INV-0042, "EBITDA", a person's name. BM25 is the reverse. Users of
 * contracts, policies and reports ask both kinds of question, so we run both
 * and fuse the rankings with Reciprocal Rank Fusion (no score calibration needed).
 *
 * Vector search is brute-force cosine over the user's own chunks, held in
 * memory per user in a byte-bounded LRU. That's exact (no ANN recall loss)
 * and fast at the size of one person's library; see README for the scale path.
 */

const CANDIDATES = 40;
const RRF_K = 60;

/** One user's searchable vectors as a single contiguous matrix (row i = chunk ids[i]). */
interface VecSet {
  gen: number;
  ids: number[];
  docIds: string[];
  dim: number;
  matrix: Float32Array;
  bytes: number;
}

/**
 * LRU cache bounded by BYTES, not users: one heavy user (100k chunks × 768
 * dims ≈ 300 MB) must not be able to multiply memory by the user count.
 * Map insertion order is the LRU order. A set larger than the whole budget is
 * used for the request and not cached.
 */
let budgetBytes = 512 * 1024 * 1024;
let cachedBytes = 0;
const cache = new Map<string, VecSet>();

export function configureVectorCache(mb: number) {
  budgetBytes = Math.max(0, mb) * 1024 * 1024;
}
export const vectorCacheStats = () => ({ users: cache.size, bytes: cachedBytes, budgetBytes });

function vectorsFor(db: DB, userId: string): VecSet {
  const gen = repo.userGeneration(userId);
  const hit = cache.get(userId);
  if (hit) {
    cache.delete(userId);
    cachedBytes -= hit.bytes;
    if (hit.gen === gen) {
      cache.set(userId, hit); // most recently used
      cachedBytes += hit.bytes;
      return hit;
    }
  }
  const rows = repo.loadVectors(db, userId);
  const dim = rows[0]?.vec.length ?? 0;
  const matrix = new Float32Array(rows.length * dim);
  for (const [i, r] of rows.entries()) matrix.set(r.vec, i * dim);
  const ids = rows.map((r) => r.id);
  const docIds = rows.map((r) => r.documentId);
  const set: VecSet = { gen, ids, docIds, dim, matrix, bytes: matrix.byteLength + ids.length * 64 };
  if (set.bytes <= budgetBytes) {
    while (cachedBytes + set.bytes > budgetBytes) {
      const first = cache.entries().next(); // Map iterates in insertion order: oldest first
      if (first.done) break;
      const [oldest, v] = first.value;
      cache.delete(oldest);
      cachedBytes -= v.bytes;
    }
    cache.set(userId, set);
    cachedBytes += set.bytes;
  }
  return set;
}

export interface Retrieved extends repo.ChunkHit {
  score: number;
  vectorSim: number | null;
}

export async function retrieve(
  db: DB,
  ai: AI,
  userId: string,
  query: string,
  opts: { limit: number; documentIds?: string[] },
): Promise<Retrieved[]> {
  const docSet = opts.documentIds?.length ? new Set(opts.documentIds) : null;

  // Lexical
  const match = toFtsQuery(query);
  const lexical = match ? repo.ftsSearch(db, userId, match, CANDIDATES, opts.documentIds) : [];

  // Semantic
  const vs = vectorsFor(db, userId);
  const sims = new Map<number, number>();
  let semantic: number[] = [];
  if (vs.ids.length) {
    const q = await ai.embedQuery(query);
    const scored: { id: number; s: number }[] = [];
    for (const [i, id] of vs.ids.entries()) {
      if (docSet && !docSet.has(vs.docIds[i] ?? "")) continue; // docIds is parallel to ids
      scored.push({ id, s: dot(q, vs.matrix, i * vs.dim, vs.dim) });
    }
    scored.sort((a, b) => b.s - a.s);
    semantic = scored.slice(0, CANDIDATES).map((x) => x.id);
    for (const x of scored.slice(0, CANDIDATES)) sims.set(x.id, x.s);
  }

  // Reciprocal Rank Fusion
  const fused = new Map<number, number>();
  lexical.forEach((id, rank) => fused.set(id, (fused.get(id) ?? 0) + 1 / (RRF_K + rank + 1)));
  semantic.forEach((id, rank) => fused.set(id, (fused.get(id) ?? 0) + 1 / (RRF_K + rank + 1)));
  const ranked = [...fused.entries()].sort((a, b) => b[1] - a[1]).slice(0, opts.limit);

  const hits = repo.getChunks(
    db,
    userId,
    ranked.map(([id]) => id),
  );
  const score = new Map(ranked);
  return hits.map((h) => ({ ...h, score: score.get(h.id) ?? 0, vectorSim: sims.get(h.id) ?? null }));
}

function dot(q: Float32Array, m: Float32Array, offset: number, dim: number) {
  let s = 0;
  const n = Math.min(q.length, dim);
  for (let i = 0; i < n; i++) s += (q[i] ?? 0) * (m[offset + i] ?? 0); // in bounds by construction
  return s;
}

const STOP = new Set(
  "a an and are as at be by can do does for from has have how i in is it its me my of on or our s should t that the their them there these this to was what when where which who why will with you your".split(
    " ",
  ),
);

/**
 * Turn free text into a safe FTS5 query: each meaningful term quoted (so user
 * input can't inject FTS syntax) and OR-ed, letting BM25 rank by how many
 * and how rare the matches are. Terms with digits/codes are kept exact.
 */
export function toFtsQuery(text: string): string | null {
  const terms = (text.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}._\-/]*/gu) ?? [])
    .map((t) => t.replace(/[._\-/]+$/, ""))
    // Single characters stay: "clause 7" and "Schedule B" hinge on them.
    .filter((t) => t.length > 0 && !STOP.has(t));
  const uniq = [...new Set(terms)].slice(0, 24);
  if (!uniq.length) return null;
  return uniq.map((t) => `"${t.replace(/"/g, "")}"`).join(" OR ");
}
