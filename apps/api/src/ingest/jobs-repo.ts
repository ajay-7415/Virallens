import type { DB } from "../db.js";
import type { VersionRow, VersionStatus } from "../repo.js";

/**
 * System-scope data access for the ingestion queue ONLY.
 *
 * Everything in repo.ts takes a userId and filters on it. These functions
 * can't: queue jobs are keyed by versionId and run outside any request. To
 * keep that exception contained, only ingest/pipeline.ts may import this
 * module, and nothing here is reachable from an HTTP route.
 */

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
