import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { optionalRow } from "./lib/rows.js";

/**
 * Storage: SQLite (built into Node, no native deps) in WAL mode.
 *
 * Invariants this schema enforces:
 *  - Every row that holds user content carries user_id, and every query in
 *    the repo layer filters by it. Cross-tenant reads are a 404, never a leak.
 *  - Deleting a user / document / version cascades to everything derived from it.
 *  - secure_delete overwrites freed pages with zeros, and FTS5 runs in
 *    secure-delete mode, so deleted text is not recoverable from the DB file.
 */

const MIGRATIONS: string[] = [
  `
  CREATE TABLE users (
    id            TEXT PRIMARY KEY,
    email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    created_at    INTEGER NOT NULL
  );

  CREATE TABLE sessions (
    token_hash  TEXT PRIMARY KEY,
    user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at  INTEGER NOT NULL,
    created_at  INTEGER NOT NULL
  );
  CREATE INDEX sessions_user ON sessions(user_id);

  -- A logical document. Its content lives in versions; exactly one version is
  -- "current" and only the current version's chunks are searchable.
  CREATE TABLE documents (
    id                 TEXT PRIMARY KEY,
    user_id            TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title              TEXT NOT NULL,
    current_version_id TEXT,
    created_at         INTEGER NOT NULL,
    updated_at         INTEGER NOT NULL
  );
  CREATE INDEX documents_user ON documents(user_id);

  CREATE TABLE document_versions (
    id           TEXT PRIMARY KEY,
    document_id  TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    version      INTEGER NOT NULL,
    filename     TEXT NOT NULL,
    mime_type    TEXT NOT NULL,
    size_bytes   INTEGER NOT NULL,
    sha256       TEXT NOT NULL,
    -- queued | processing | ready | failed | superseded
    status       TEXT NOT NULL,
    error        TEXT,
    page_count   INTEGER,
    chunk_count  INTEGER,
    warnings     TEXT NOT NULL DEFAULT '[]',   -- JSON string[]
    overview     TEXT,                         -- JSON {summary, keyPoints, suggestedQuestions}
    created_at   INTEGER NOT NULL,
    ready_at     INTEGER,
    UNIQUE (document_id, version)
  );
  CREATE INDEX versions_user ON document_versions(user_id);
  CREATE INDEX versions_status ON document_versions(status);

  CREATE TABLE chunks (
    id          INTEGER PRIMARY KEY,
    version_id  TEXT NOT NULL REFERENCES document_versions(id) ON DELETE CASCADE,
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    ord         INTEGER NOT NULL,
    page_start  INTEGER,
    page_end    INTEGER,
    heading     TEXT NOT NULL DEFAULT '',
    text        TEXT NOT NULL,
    flagged     INTEGER NOT NULL DEFAULT 0,  -- looks like an instruction aimed at an AI
    embedding   BLOB                         -- Float32Array, L2-normalised
  );
  CREATE INDEX chunks_user ON chunks(user_id);
  CREATE INDEX chunks_version ON chunks(version_id);

  CREATE VIRTUAL TABLE chunks_fts USING fts5(
    text, heading,
    content='chunks', content_rowid='id',
    tokenize='porter unicode61 remove_diacritics 2'
  );
  INSERT INTO chunks_fts(chunks_fts, rank) VALUES('secure-delete', 1);

  CREATE TRIGGER chunks_ai AFTER INSERT ON chunks BEGIN
    INSERT INTO chunks_fts(rowid, text, heading) VALUES (new.id, new.text, new.heading);
  END;
  CREATE TRIGGER chunks_ad AFTER DELETE ON chunks BEGIN
    INSERT INTO chunks_fts(chunks_fts, rowid, text, heading) VALUES ('delete', old.id, old.text, old.heading);
  END;

  CREATE TABLE conversations (
    id          TEXT PRIMARY KEY,
    user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title       TEXT NOT NULL,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
  );
  CREATE INDEX conversations_user ON conversations(user_id, updated_at DESC);

  CREATE TABLE messages (
    id              TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role            TEXT NOT NULL,           -- user | assistant
    content         TEXT NOT NULL,
    status          TEXT,                    -- answered | partial | not_found | error | redacted
    citations       TEXT NOT NULL DEFAULT '[]',
    created_at      INTEGER NOT NULL
  );
  CREATE INDEX messages_conv ON messages(conversation_id, created_at);

  -- Which documents an answer drew on, so deleting a document can find and
  -- redact every answer (and quote) derived from it.
  CREATE TABLE message_sources (
    message_id  TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    document_id TEXT NOT NULL,
    user_id     TEXT NOT NULL,
    PRIMARY KEY (message_id, document_id)
  );
  CREATE INDEX message_sources_doc ON message_sources(document_id);
  `,
  // Overviews are best-effort and generated after a version goes live, so
  // "overview IS NULL" can mean "still writing" or "gave up". Clients poll on
  // the former only, so the two must be told apart.
  // pending | ready | failed
  `
  ALTER TABLE document_versions ADD COLUMN overview_status TEXT NOT NULL DEFAULT 'pending';
  UPDATE document_versions SET overview_status = 'ready' WHERE overview IS NOT NULL AND overview <> 'null';
  -- Migrations run at startup, when no overview can be in flight: any live
  -- version still without one is never going to get it.
  UPDATE document_versions SET overview_status = 'failed'
   WHERE overview_status = 'pending' AND status IN ('ready', 'superseded');
  `,
];

export type DB = DatabaseSync;

export function openDb(dataDir: string, filename = "doclens.db"): DB {
  let file = ":memory:";
  if (filename !== ":memory:") {
    fs.mkdirSync(dataDir, { recursive: true });
    file = path.join(dataDir, filename);
  }
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    PRAGMA secure_delete = ON;
    PRAGMA busy_timeout = 5000;
  `);
  migrate(db);
  return db;
}

function migrate(db: DB) {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_version (v INTEGER NOT NULL)`);
  const row = optionalRow(z.object({ v: z.number() }), "schema_version", db.prepare(`SELECT v FROM schema_version`).get());
  if (!row) db.prepare(`INSERT INTO schema_version (v) VALUES (0)`).run();
  const applied = row?.v ?? 0;
  for (const [i, sql] of MIGRATIONS.entries()) {
    if (i < applied) continue;
    tx(db, () => {
      db.exec(sql);
      db.prepare(`UPDATE schema_version SET v = ?`).run(i + 1);
    });
  }
}

/** Run fn inside a transaction (re-entrant: nested calls join the outer one). */
export function tx<T>(db: DB, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/** After a deletion: fold the WAL back into the main file so freed (zeroed) pages replace old content on disk. */
export function checkpoint(db: DB) {
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
}
