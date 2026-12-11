import { z } from "zod";
import { type DB, checkpoint, tx } from "./db.js";
import type { Chunk } from "./ingest/chunk.js";
import { newId, now } from "./lib/ids.js";
import { CorruptRowError, jsonColumn, optionalRow, row, rows, sqlBlob, sqlBool } from "./lib/rows.js";

/**
 * Every SQL statement in the app lives here. Rule: every function that touches
 * user content takes userId and filters on it IN SQL. Nothing fetches by id
 * and then checks ownership.
 *
 * Every row read is parsed by a zod schema (lib/rows.ts), JSON columns
 * included, so a corrupt row throws CorruptRowError here instead of flowing
 * on as the wrong type.
 */

const idRow = z.object({ id: z.string() });

// ---------------------------------------------------------------- change tracking
// Retrieval caches each user's vectors in memory; any write that changes what
// is searchable bumps the user's generation so the cache reloads.
const generations = new Map<string, number>();
export const userGeneration = (userId: string) => generations.get(userId) ?? 0;
const bump = (userId: string) => generations.set(userId, userGeneration(userId) + 1);

// ---------------------------------------------------------------- users

export function createUser(db: DB, email: string, passwordHash: string) {
  const id = newId();
  db.prepare(`INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, ?, ?)`).run(
    id,
    email,
    passwordHash,
    now(),
  );
  return id;
}

const userRow = z.object({ id: z.string(), email: z.string(), passwordHash: z.string() });

export function findUserByEmail(db: DB, email: string) {
  return optionalRow(
    userRow,
    "user",
    db.prepare(`SELECT id, email, password_hash AS passwordHash FROM users WHERE email = ?`).get(email),
  );
}

/** Account deletion: everything cascades (sessions, documents, chunks, chats). */
export function deleteUser(db: DB, userId: string) {
  tx(db, () => db.prepare(`DELETE FROM users WHERE id = ?`).run(userId));
  bump(userId);
  checkpoint(db);
}

// ---------------------------------------------------------------- documents

export const versionStatus = z.enum(["queued", "processing", "ready", "failed", "superseded"]);
export type VersionStatus = z.infer<typeof versionStatus>;

export const overviewSchema = z.object({
  summary: z.string(),
  keyPoints: z.array(z.string()),
  suggestedQuestions: z.array(z.string()),
});
export type Overview = z.infer<typeof overviewSchema>;

const versionRow = z.object({
  id: z.string(),
  documentId: z.string(),
  version: z.number(),
  filename: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number(),
  sha256: z.string(),
  status: versionStatus,
  error: z.string().nullable(),
  pageCount: z.number().nullable(),
  chunkCount: z.number().nullable(),
  warnings: jsonColumn(z.array(z.string())),
  // Older rows may hold the JSON text "null" rather than SQL NULL.
  overview: jsonColumn(overviewSchema.nullable()).nullable(),
  /** pending = still being written (clients poll); failed = never coming (clients stop). */
  overviewStatus: z.enum(["pending", "ready", "failed"]),
  createdAt: z.number(),
  readyAt: z.number().nullable(),
});
export type VersionRow = z.infer<typeof versionRow>;

const VERSION_COLS = `
  v.id, v.document_id AS documentId, v.version, v.filename, v.mime_type AS mimeType,
  v.size_bytes AS sizeBytes, v.sha256, v.status, v.error, v.page_count AS pageCount,
  v.chunk_count AS chunkCount, v.warnings, v.overview, v.overview_status AS overviewStatus, v.created_at AS createdAt, v.ready_at AS readyAt`;

const documentRow = z.object({
  id: z.string(),
  title: z.string(),
  currentVersionId: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

export interface DocumentSummary {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  current: VersionRow | null;
  /** The newest version if it is not yet current (queued/processing/failed). */
  pending: VersionRow | null;
  versionCount: number;
}

export function listDocuments(db: DB, userId: string): DocumentSummary[] {
  const docs = rows(
    documentRow,
    "document",
    db
      .prepare(
        `SELECT id, title, current_version_id AS currentVersionId, created_at AS createdAt, updated_at AS updatedAt
           FROM documents WHERE user_id = ? ORDER BY updated_at DESC`,
      )
      .all(userId),
  );
  const versions = rows(
    versionRow,
    "document_version",
    db.prepare(`SELECT ${VERSION_COLS} FROM document_versions v WHERE v.user_id = ? ORDER BY v.version DESC`).all(userId),
  );
  const byDoc = new Map<string, VersionRow[]>();
  for (const v of versions) byDoc.set(v.documentId, [...(byDoc.get(v.documentId) ?? []), v]);
  return docs.map((d) => {
    const vs = byDoc.get(d.id) ?? [];
    const current = vs.find((v) => v.id === d.currentVersionId) ?? null;
    const newest = vs[0] ?? null;
    return {
      id: d.id,
      title: d.title,
      createdAt: d.createdAt,
      updatedAt: d.updatedAt,
      current,
      pending: newest && newest.id !== current?.id && newest.status !== "superseded" ? newest : null,
      versionCount: vs.length,
    };
  });
}

export function getDocument(db: DB, userId: string, documentId: string) {
  const doc = optionalRow(
    documentRow,
    "document",
    db
      .prepare(
        `SELECT id, title, current_version_id AS currentVersionId, created_at AS createdAt, updated_at AS updatedAt
           FROM documents WHERE id = ? AND user_id = ?`,
      )
      .get(documentId, userId),
  );
  if (!doc) return null;
  const versions = rows(
    versionRow,
    "document_version",
    db
      .prepare(`SELECT ${VERSION_COLS} FROM document_versions v WHERE v.document_id = ? AND v.user_id = ? ORDER BY v.version DESC`)
      .all(documentId, userId),
  );
  return { ...doc, versions };
}

export function findVersionBySha(db: DB, userId: string, documentId: string, sha: string) {
  return optionalRow(
    idRow,
    "document_version",
    db
      .prepare(
        `SELECT id FROM document_versions
          WHERE user_id = ? AND document_id = ? AND sha256 = ? AND status IN ('queued','processing','ready')`,
      )
      .get(userId, documentId, sha),
  );
}

interface NewVersion {
  filename: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
}

export function createDocument(db: DB, userId: string, title: string, v: NewVersion) {
  return tx(db, () => {
    const documentId = newId();
    const t = now();
    db.prepare(`INSERT INTO documents (id, user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`).run(
      documentId,
      userId,
      title,
      t,
      t,
    );
    const versionId = insertVersion(db, userId, documentId, 1, v);
    return { documentId, versionId, version: 1 };
  });
}

/** Returns null if the document doesn't exist for this user. */
export function addVersion(db: DB, userId: string, documentId: string, v: NewVersion) {
  return tx(db, () => {
    const doc = db.prepare(`SELECT id FROM documents WHERE id = ? AND user_id = ?`).get(documentId, userId);
    if (!doc) return null;
    const { n } = row(
      z.object({ n: z.number() }),
      "document_version max",
      db.prepare(`SELECT COALESCE(MAX(version), 0) AS n FROM document_versions WHERE document_id = ?`).get(documentId),
    );
    const versionId = insertVersion(db, userId, documentId, n + 1, v);
    db.prepare(`UPDATE documents SET updated_at = ? WHERE id = ?`).run(now(), documentId);
    return { documentId, versionId, version: n + 1 };
  });
}

function insertVersion(db: DB, userId: string, documentId: string, version: number, v: NewVersion) {
  const id = newId();
  db.prepare(
    `INSERT INTO document_versions (id, document_id, user_id, version, filename, mime_type, size_bytes, sha256, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)`,
  ).run(id, documentId, userId, version, v.filename, v.mimeType, v.sizeBytes, v.sha256, now());
  return id;
}

export function renameDocument(db: DB, userId: string, documentId: string, title: string) {
  const r = db.prepare(`UPDATE documents SET title = ?, updated_at = ? WHERE id = ? AND user_id = ?`).run(
    title,
    now(),
    documentId,
    userId,
  );
  return r.changes > 0;
}

/**
 * Atomically make `versionId` the searchable version of its document: insert
 * its chunks, delete the previous version's chunks, flip the pointer. Readers
 * see either the old version or the new one, never both and never neither.
 *
 * If a newer version already went live (uploads finished out of order) this
 * version is discarded instead. Returns whether it went live.
 */
export function activateVersion(
  db: DB,
  job: { userId: string; documentId: string; versionId: string; version: number },
  chunks: (Chunk & { embedding: Float32Array })[],
): boolean {
  const live = tx(db, () => {
    const doc = optionalRow(
      z.object({ cur: z.string().nullable(), curVersion: z.number().nullable() }),
      "document pointer",
      db
        .prepare(
          `SELECT d.current_version_id AS cur, v.version AS curVersion
             FROM documents d LEFT JOIN document_versions v ON v.id = d.current_version_id
            WHERE d.id = ? AND d.user_id = ?`,
        )
        .get(job.documentId, job.userId),
    );
    if (!doc) return false; // deleted while processing

    if (doc.curVersion !== null && doc.curVersion > job.version) {
      db.prepare(`UPDATE document_versions SET status = 'superseded' WHERE id = ?`).run(job.versionId);
      return false;
    }

    const ins = db.prepare(
      `INSERT INTO chunks (version_id, document_id, user_id, ord, page_start, page_end, heading, text, flagged, embedding)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const c of chunks) {
      ins.run(
        job.versionId,
        job.documentId,
        job.userId,
        c.ord,
        c.pageStart,
        c.pageEnd,
        c.heading,
        c.text,
        c.flagged ? 1 : 0,
        new Uint8Array(c.embedding.buffer, c.embedding.byteOffset, c.embedding.byteLength),
      );
    }
    if (doc.cur) {
      db.prepare(`DELETE FROM chunks WHERE version_id = ?`).run(doc.cur);
      db.prepare(`UPDATE document_versions SET status = 'superseded' WHERE id = ?`).run(doc.cur);
    }
    db.prepare(
      `UPDATE document_versions SET status = 'ready', chunk_count = ?, ready_at = ?, error = NULL WHERE id = ?`,
    ).run(chunks.length, now(), job.versionId);
    db.prepare(`UPDATE documents SET current_version_id = ?, updated_at = ? WHERE id = ?`).run(
      job.versionId,
      now(),
      job.documentId,
    );
    return true;
  });
  bump(job.userId);
  if (live) checkpoint(db);
  return live;
}

export const REDACTED_ANSWER =
  "This answer was removed because a document it was based on has been deleted.";

/**
 * Hard delete. Removes the document, all versions, chunks, embeddings and FTS
 * entries (cascade + triggers), and redacts every assistant answer that drew
 * on it, because those answers and quotes are content taken from the document.
 */
export function deleteDocument(db: DB, userId: string, documentId: string): boolean {
  const deleted = tx(db, () => {
    const doc = db.prepare(`SELECT id FROM documents WHERE id = ? AND user_id = ?`).get(documentId, userId);
    if (!doc) return false;
    db.prepare(
      `UPDATE messages SET content = ?, citations = '[]', status = 'redacted'
        WHERE user_id = ? AND id IN (SELECT message_id FROM message_sources WHERE document_id = ? AND user_id = ?)`,
    ).run(REDACTED_ANSWER, userId, documentId, userId);
    db.prepare(`DELETE FROM message_sources WHERE document_id = ? AND user_id = ?`).run(documentId, userId);
    db.prepare(`DELETE FROM documents WHERE id = ? AND user_id = ?`).run(documentId, userId);
    return true;
  });
  if (deleted) {
    bump(userId);
    checkpoint(db);
  }
  return deleted;
}

// ---------------------------------------------------------------- retrieval

const chunkHitRow = z.object({
  id: z.number(),
  documentId: z.string(),
  versionId: z.string(),
  version: z.number(),
  title: z.string(),
  filename: z.string(),
  heading: z.string(),
  text: z.string(),
  pageStart: z.number().nullable(),
  pageEnd: z.number().nullable(),
  flagged: sqlBool,
});
export type ChunkHit = z.infer<typeof chunkHitRow>;

/** Searchable = belongs to the user AND to the document's current, ready version. */
const SEARCHABLE = `
  JOIN document_versions v ON v.id = c.version_id AND v.status = 'ready'
  JOIN documents d ON d.id = c.document_id AND d.current_version_id = c.version_id`;

function docFilter(documentIds: string[] | undefined): { sql: string; params: string[] } {
  if (!documentIds?.length) return { sql: "", params: [] };
  return { sql: ` AND c.document_id IN (${documentIds.map(() => "?").join(",")})`, params: documentIds };
}

const chunkIdRow = z.object({ id: z.number() });

export function ftsSearch(db: DB, userId: string, match: string, limit: number, documentIds?: string[]) {
  const f = docFilter(documentIds);
  return db
    .prepare(
      `SELECT c.id FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.rowid ${SEARCHABLE}
        WHERE chunks_fts MATCH ? AND c.user_id = ?${f.sql}
        ORDER BY bm25(chunks_fts, 1.0, 0.4) LIMIT ?`,
    )
    .all(match, userId, ...f.params, limit)
    .map((r) => row(chunkIdRow, "chunk id", r).id);
}

const vectorRow = z.object({ id: z.number(), documentId: z.string(), embedding: sqlBlob });

export function loadVectors(db: DB, userId: string) {
  return db
    .prepare(`SELECT c.id, c.document_id AS documentId, c.embedding FROM chunks c ${SEARCHABLE} WHERE c.user_id = ?`)
    .all(userId)
    .map((r) => {
      const { id, documentId, embedding: b } = row(vectorRow, "chunk vector", r);
      if (b.byteLength % 4 !== 0) throw new CorruptRowError("chunk vector", "embedding: length not a multiple of 4");
      // Copy into an aligned buffer: the SQLite blob may not be 4-byte aligned.
      const vec = new Float32Array(b.byteLength / 4);
      new Uint8Array(vec.buffer).set(b);
      return { id, documentId, vec };
    });
}

export function getChunks(db: DB, userId: string, ids: number[]): ChunkHit[] {
  if (!ids.length) return [];
  const hits = rows(
    chunkHitRow,
    "chunk",
    db
      .prepare(
        `SELECT c.id, c.document_id AS documentId, c.version_id AS versionId, v.version, d.title, v.filename,
                c.heading, c.text, c.page_start AS pageStart, c.page_end AS pageEnd, c.flagged
           FROM chunks c ${SEARCHABLE}
          WHERE c.user_id = ? AND c.id IN (${ids.map(() => "?").join(",")})`,
      )
      .all(userId, ...ids),
  );
  const byId = new Map(hits.map((r) => [r.id, r]));
  return ids.flatMap((id) => byId.get(id) ?? []);
}

// ---------------------------------------------------------------- conversations

export const citationSchema = z.object({
  n: z.number(),
  chunkId: z.number(),
  documentId: z.string(),
  versionId: z.string(),
  version: z.number(),
  title: z.string(),
  heading: z.string(),
  pageStart: z.number().nullable(),
  pageEnd: z.number().nullable(),
  quote: z.string(),
  /** The quote was found in the cited passage (server-checked, deterministic). */
  verified: z.boolean(),
  /**
   * The quote backs the sentence(s) citing it (model-checked). null = not
   * checked: quote unverified, check failed, or stored before this existed.
   */
  supported: z.boolean().nullable().default(null),
});
export type Citation = z.infer<typeof citationSchema>;

const messageRow = z.object({
  id: z.string(),
  role: z.enum(["user", "assistant"]),
  content: z.string(),
  status: z.string().nullable(),
  citations: jsonColumn(z.array(citationSchema)),
  createdAt: z.number(),
});
export type MessageRow = z.infer<typeof messageRow>;

const conversationRow = z.object({ id: z.string(), title: z.string(), createdAt: z.number(), updatedAt: z.number() });

export function listConversations(db: DB, userId: string) {
  return rows(
    conversationRow,
    "conversation",
    db
      .prepare(
        `SELECT id, title, created_at AS createdAt, updated_at AS updatedAt
           FROM conversations WHERE user_id = ? ORDER BY updated_at DESC LIMIT 200`,
      )
      .all(userId),
  );
}

export function createConversation(db: DB, userId: string, title: string) {
  const id = newId();
  const t = now();
  db.prepare(`INSERT INTO conversations (id, user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`).run(
    id,
    userId,
    title,
    t,
    t,
  );
  return id;
}

export function getConversation(db: DB, userId: string, conversationId: string) {
  const conv = optionalRow(
    conversationRow,
    "conversation",
    db
      .prepare(`SELECT id, title, created_at AS createdAt, updated_at AS updatedAt FROM conversations WHERE id = ? AND user_id = ?`)
      .get(conversationId, userId),
  );
  if (!conv) return null;
  const messages = rows(
    messageRow,
    "message",
    db
      .prepare(
        `SELECT id, role, content, status, citations, created_at AS createdAt
           FROM messages WHERE conversation_id = ? AND user_id = ? ORDER BY created_at, rowid`,
      )
      .all(conversationId, userId),
  );
  return { ...conv, messages };
}

export function deleteConversation(db: DB, userId: string, conversationId: string) {
  const r = db.prepare(`DELETE FROM conversations WHERE id = ? AND user_id = ?`).run(conversationId, userId);
  if (r.changes > 0) checkpoint(db);
  return r.changes > 0;
}

export function addMessage(
  db: DB,
  userId: string,
  conversationId: string,
  m: { role: "user" | "assistant"; content: string; status?: string; citations?: Citation[] },
) {
  return tx(db, () => {
    const id = newId();
    const t = now();
    db.prepare(
      `INSERT INTO messages (id, conversation_id, user_id, role, content, status, citations, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, conversationId, userId, m.role, m.content, m.status ?? null, JSON.stringify(m.citations ?? []), t);
    const docs = new Set((m.citations ?? []).map((c) => c.documentId));
    const src = db.prepare(`INSERT OR IGNORE INTO message_sources (message_id, document_id, user_id) VALUES (?, ?, ?)`);
    for (const d of docs) src.run(id, d, userId);
    db.prepare(`UPDATE conversations SET updated_at = ? WHERE id = ? AND user_id = ?`).run(t, conversationId, userId);
    return { id, createdAt: t };
  });
}

/** Record that an answer used these documents even if it cited none of them (e.g. a "not found" that saw them). */
export function addMessageSources(db: DB, userId: string, messageId: string, documentIds: string[]) {
  const src = db.prepare(`INSERT OR IGNORE INTO message_sources (message_id, document_id, user_id) VALUES (?, ?, ?)`);
  for (const d of new Set(documentIds)) src.run(messageId, d, userId);
}

const passageRow = z.object({
  id: z.number(),
  text: z.string(),
  heading: z.string(),
  pageStart: z.number().nullable(),
  pageEnd: z.number().nullable(),
  version: z.number(),
  // `=` against a NULL current_version_id yields NULL, i.e. not current.
  isCurrent: z.union([sqlBool, z.null().transform(() => false)]),
  title: z.string(),
});

/** The full stored passage behind a citation, if it still exists (old versions' chunks are deleted). */
export function getPassage(db: DB, userId: string, documentId: string, chunkId: number) {
  return (
    optionalRow(
      passageRow,
      "passage",
      db
        .prepare(
          `SELECT c.id, c.text, c.heading, c.page_start AS pageStart, c.page_end AS pageEnd, v.version,
                  (d.current_version_id = c.version_id) AS isCurrent, d.title
             FROM chunks c JOIN document_versions v ON v.id = c.version_id JOIN documents d ON d.id = c.document_id
            WHERE c.id = ? AND c.document_id = ? AND c.user_id = ?`,
        )
        .get(chunkId, documentId, userId),
    ) ?? null
  );
}
