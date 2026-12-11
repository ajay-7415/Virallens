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
 * memory per user. That's exact (no ANN recall loss) and takes milliseconds
 * at the size of one person's library (~100k chunks); see README for the scale path.
 */

const CANDIDATES = 40;
const RRF_K = 60;

interface VecEntry {
  id: number;
  documentId: string;
  vec: Float32Array;
}
const cache = new Map<string, { gen: number; entries: VecEntry[] }>();

function vectorsFor(db: DB, userId: string): VecEntry[] {
  const gen = repo.userGeneration(userId);
  const hit = cache.get(userId);
  if (hit && hit.gen === gen) return hit.entries;
  const entries = repo.loadVectors(db, userId);
  cache.set(userId, { gen, entries });
  // Keep memory bounded: drop the oldest-cached users beyond a cap.
  if (cache.size > 200) cache.delete(cache.keys().next().value!);
  return entries;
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
  const entries = vectorsFor(db, userId).filter((e) => !docSet || docSet.has(e.documentId));
  const sims = new Map<number, number>();
  let semantic: number[] = [];
  if (entries.length) {
    const q = await ai.embedQuery(query);
    const scored = entries.map((e) => ({ id: e.id, s: dot(q, e.vec) }));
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

function dot(a: Float32Array, b: Float32Array) {
  let s = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) s += a[i]! * b[i]!;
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
