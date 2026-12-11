import { type DB, checkpoint, tx } from "./db.js";
import type { Chunk } from "./ingest/chunk.js";
import { newId, now } from "./lib/ids.js";

/**
 * Every SQL statement in the app lives here. Rule: every function that touches
 * user content takes userId and filters on it IN SQL. Nothing fetches by id
 * and then checks ownership.
 */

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

export function findUserByEmail(db: DB, email: string) {
  return db.prepare(`SELECT id, email, password_hash AS passwordHash FROM users WHERE email = ?`).get(email) as
    | { id: string; email: string; passwordHash: string }
    | undefined;
}

/** Account deletion: everything cascades (sessions, documents, chunks, chats). */
export function deleteUser(db: DB, userId: string) {
  tx(db, () => db.prepare(`DELETE FROM users WHERE id = ?`).run(userId));
  bump(userId);
  checkpoint(db);
}

// ---------------------------------------------------------------- documents

export type VersionStatus = "queued" | "processing" | "ready" | "failed" | "superseded";

export interface VersionRow {
  id: string;
  documentId: string;
  version: number;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  status: VersionStatus;
  error: string | null;
  pageCount: number | null;
  chunkCount: number | null;
  warnings: string[];
  overview: { summary: string; keyPoints: string[]; suggestedQuestions: string[] } | null;
  createdAt: number;
  readyAt: number | null;
}

const VERSION_COLS = `
  v.id, v.document_id AS documentId, v.version, v.filename, v.mime_type AS mimeType,
  v.size_bytes AS sizeBytes, v.sha256, v.status, v.error, v.page_count AS pageCount,
  v.chunk_count AS chunkCount, v.warnings, v.overview, v.created_at AS createdAt, v.ready_at AS readyAt`;

function hydrateVersion(r: Record<string, unknown>): VersionRow {
  return {
    ...(r as unknown as VersionRow),
    warnings: JSON.parse((r.warnings as string) || "[]"),
    overview: r.overview ? JSON.parse(r.overview as string) : null,
  };
}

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
  const docs = db
    .prepare(
      `SELECT id, title, current_version_id AS currentVersionId, created_at AS createdAt, updated_at AS updatedAt
         FROM documents WHERE user_id = ? ORDER BY updated_at DESC`,
    )
    .all(userId) as { id: string; title: string; currentVersionId: string | null; createdAt: number; updatedAt: number }[];
  const versions = db
    .prepare(`SELECT ${VERSION_COLS} FROM document_versions v WHERE v.user_id = ? ORDER BY v.version DESC`)
    .all(userId)
    .map((r) => hydrateVersion(r as Record<string, unknown>));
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
  const doc = db
    .prepare(
      `SELECT id, title, current_version_id AS currentVersionId, created_at AS createdAt, updated_at AS updatedAt
         FROM documents WHERE id = ? AND user_id = ?`,
    )
    .get(documentId, userId) as
    | { id: string; title: string; currentVersionId: string | null; createdAt: number; updatedAt: number }
    | undefined;
  if (!doc) return null;
  const versions = db
    .prepare(`SELECT ${VERSION_COLS} FROM document_versions v WHERE v.document_id = ? AND v.user_id = ? ORDER BY v.version DESC`)
    .all(documentId, userId)
    .map((r) => hydrateVersion(r as Record<string, unknown>));
  return { ...doc, versions };
}

export function findVersionBySha(db: DB, userId: string, documentId: string, sha: string) {
  return db
    .prepare(
      `SELECT id FROM document_versions
        WHERE user_id = ? AND document_id = ? AND sha256 = ? AND status IN ('queued','processing','ready')`,
    )
    .get(userId, documentId, sha) as { id: string } | undefined;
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
    const { n } = db
      .prepare(`SELECT COALESCE(MAX(version), 0) AS n FROM document_versions WHERE document_id = ?`)
      .get(documentId) as { n: number };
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

/** Internal (queue): version + owner, regardless of user. */
export function getVersionForJob(db: DB, versionId: string) {
  return db
    .prepare(
      `SELECT v.id, v.user_id AS userId, v.document_id AS documentId, v.version, v.filename, v.status, d.title
         FROM document_versions v JOIN documents d ON d.id = v.document_id WHERE v.id = ?`,
    )
    .get(versionId) as
    | { id: string; userId: string; documentId: string; version: number; filename: string; status: VersionStatus; title: string }
    | undefined;
}

export function listUnfinishedVersions(db: DB) {
  return db.prepare(`SELECT id FROM document_versions WHERE status IN ('queued','processing') ORDER BY created_at`).all() as {
    id: string;
  }[];
}

export function setVersionStatus(
  db: DB,
  versionId: string,
  status: VersionStatus,
  fields: { error?: string; pageCount?: number | null; warnings?: string[] } = {},
) {
  db.prepare(
    `UPDATE document_versions
        SET status = ?, error = ?, page_count = COALESCE(?, page_count), warnings = COALESCE(?, warnings)
      WHERE id = ?`,
  ).run(status, fields.error ?? null, fields.pageCount ?? null, fields.warnings ? JSON.stringify(fields.warnings) : null, versionId);
}

export function setVersionOverview(db: DB, versionId: string, overview: VersionRow["overview"]) {
  db.prepare(`UPDATE document_versions SET overview = ? WHERE id = ?`).run(JSON.stringify(overview), versionId);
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
    const doc = db
      .prepare(
        `SELECT d.current_version_id AS cur, v.version AS curVersion
           FROM documents d LEFT JOIN document_versions v ON v.id = d.current_version_id
          WHERE d.id = ? AND d.user_id = ?`,
      )
      .get(job.documentId, job.userId) as { cur: string | null; curVersion: number | null } | undefined;
    if (!doc) return false; // deleted while processing

    if (doc.curVersion !== null && doc.curVersion > job.version) {
      setVersionStatus(db, job.versionId, "superseded");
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

export interface ChunkHit {
  id: number;
  documentId: string;
  versionId: string;
  version: number;
  title: string;
  filename: string;
  heading: string;
  text: string;
  pageStart: number | null;
  pageEnd: number | null;
  flagged: boolean;
}

/** Searchable = belongs to the user AND to the document's current, ready version. */
const SEARCHABLE = `
  JOIN document_versions v ON v.id = c.version_id AND v.status = 'ready'
  JOIN documents d ON d.id = c.document_id AND d.current_version_id = c.version_id`;

function docFilter(documentIds: string[] | undefined): { sql: string; params: string[] } {
  if (!documentIds?.length) return { sql: "", params: [] };
  return { sql: ` AND c.document_id IN (${documentIds.map(() => "?").join(",")})`, params: documentIds };
}

export function ftsSearch(db: DB, userId: string, match: string, limit: number, documentIds?: string[]) {
  const f = docFilter(documentIds);
  return db
    .prepare(
      `SELECT c.id FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.rowid ${SEARCHABLE}
        WHERE chunks_fts MATCH ? AND c.user_id = ?${f.sql}
        ORDER BY bm25(chunks_fts, 1.0, 0.4) LIMIT ?`,
    )
    .all(match, userId, ...f.params, limit)
    .map((r) => (r as { id: number }).id);
}

export function loadVectors(db: DB, userId: string) {
  return db
    .prepare(`SELECT c.id, c.document_id AS documentId, c.embedding FROM chunks c ${SEARCHABLE} WHERE c.user_id = ?`)
    .all(userId)
    .map((r) => {
      const row = r as { id: number; documentId: string; embedding: Uint8Array };
      const b = row.embedding;
      // Copy into an aligned buffer: the SQLite blob may not be 4-byte aligned.
      const vec = new Float32Array(b.byteLength / 4);
      new Uint8Array(vec.buffer).set(b);
      return { id: row.id, documentId: row.documentId, vec };
    });
}

export function getChunks(db: DB, userId: string, ids: number[]): ChunkHit[] {
  if (!ids.length) return [];
  const rows = db
    .prepare(
      `SELECT c.id, c.document_id AS documentId, c.version_id AS versionId, v.version, d.title, v.filename,
              c.heading, c.text, c.page_start AS pageStart, c.page_end AS pageEnd, c.flagged
         FROM chunks c ${SEARCHABLE}
        WHERE c.user_id = ? AND c.id IN (${ids.map(() => "?").join(",")})`,
    )
    .all(userId, ...ids) as unknown as (Omit<ChunkHit, "flagged"> & { flagged: number })[];
  const byId = new Map(rows.map((r) => [r.id, { ...r, flagged: !!r.flagged }]));
  return ids.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []));
}

/** Text sample for the document overview: first chunks plus an even spread through the rest. */
export function sampleVersionText(db: DB, versionId: string, maxChars: number) {
  const rows = db.prepare(`SELECT heading, text FROM chunks WHERE version_id = ? ORDER BY ord`).all(versionId) as {
    heading: string;
    text: string;
  }[];
  const total = rows.reduce((s, r) => s + r.text.length, 0);
  if (total <= maxChars) return rows;
  const head = Math.min(rows.length, 6);
  const stride = Math.max(1, Math.ceil((rows.length - head) / Math.max(1, Math.floor(maxChars / 1500) - head)));
  const picked = rows.slice(0, head);
  for (let i = head; i < rows.length; i += stride) picked.push(rows[i]!);
  return picked;
}

// ---------------------------------------------------------------- conversations

export interface Citation {
  n: number;
  chunkId: number;
  documentId: string;
  versionId: string;
  version: number;
  title: string;
  heading: string;
  pageStart: number | null;
  pageEnd: number | null;
  quote: string;
  verified: boolean;
}

export interface MessageRow {
  id: string;
  role: "user" | "assistant";
  content: string;
  status: string | null;
  citations: Citation[];
  createdAt: number;
}

export function listConversations(db: DB, userId: string) {
  return db
    .prepare(
      `SELECT id, title, created_at AS createdAt, updated_at AS updatedAt
         FROM conversations WHERE user_id = ? ORDER BY updated_at DESC LIMIT 200`,
    )
    .all(userId) as { id: string; title: string; createdAt: number; updatedAt: number }[];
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
  const conv = db
    .prepare(`SELECT id, title, created_at AS createdAt, updated_at AS updatedAt FROM conversations WHERE id = ? AND user_id = ?`)
    .get(conversationId, userId) as { id: string; title: string; createdAt: number; updatedAt: number } | undefined;
  if (!conv) return null;
  const messages = (
    db
      .prepare(
        `SELECT id, role, content, status, citations, created_at AS createdAt
           FROM messages WHERE conversation_id = ? AND user_id = ? ORDER BY created_at, rowid`,
      )
      .all(conversationId, userId) as unknown as (Omit<MessageRow, "citations"> & { citations: string })[]
  ).map((m) => ({ ...m, citations: JSON.parse(m.citations) as Citation[] }));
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

/** The full stored passage behind a citation, if it still exists (old versions' chunks are deleted). */
export function getPassage(db: DB, userId: string, documentId: string, chunkId: number) {
  const row = db
    .prepare(
      `SELECT c.id, c.text, c.heading, c.page_start AS pageStart, c.page_end AS pageEnd, v.version,
              (d.current_version_id = c.version_id) AS isCurrent, d.title
         FROM chunks c JOIN document_versions v ON v.id = c.version_id JOIN documents d ON d.id = c.document_id
        WHERE c.id = ? AND c.document_id = ? AND c.user_id = ?`,
    )
    .get(chunkId, documentId, userId) as
    | { id: number; text: string; heading: string; pageStart: number | null; pageEnd: number | null; version: number; isCurrent: number; title: string }
    | undefined;
  return row ? { ...row, isCurrent: !!row.isCurrent } : null;
}
