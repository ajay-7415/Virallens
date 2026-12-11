import { z } from "zod";
import type { DB } from "../db.js";
import { optionalRow, rows } from "../lib/rows.js";
import { type Overview, type VersionStatus, versionStatus } from "../repo.js";

/**
 * System-scope data access for the ingestion queue ONLY.
 *
 * Everything in repo.ts takes a userId and filters on it. These functions
 * can't: queue jobs are keyed by versionId and run outside any request. To
 * keep that exception contained, only ingest/pipeline.ts may import this
 * module, and nothing here is reachable from an HTTP route.
 */

const jobRow = z.object({
  id: z.string(),
  userId: z.string(),
  documentId: z.string(),
  version: z.number(),
  filename: z.string(),
  status: versionStatus,
  title: z.string(),
});

/** Internal (queue): version + owner, regardless of user. */
export function getVersionForJob(db: DB, versionId: string) {
  return optionalRow(
    jobRow,
    "ingest job",
    db
      .prepare(
        `SELECT v.id, v.user_id AS userId, v.document_id AS documentId, v.version, v.filename, v.status, d.title
           FROM document_versions v JOIN documents d ON d.id = v.document_id WHERE v.id = ?`,
      )
      .get(versionId),
  );
}

export function listUnfinishedVersions(db: DB) {
  return rows(
    z.object({ id: z.string() }),
    "document_version",
    db.prepare(`SELECT id FROM document_versions WHERE status IN ('queued','processing') ORDER BY created_at`).all(),
  );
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

export function setVersionOverview(db: DB, versionId: string, overview: Overview) {
  db.prepare(`UPDATE document_versions SET overview = ?, overview_status = 'ready' WHERE id = ?`).run(
    JSON.stringify(overview),
    versionId,
  );
}

/** The overview won't be written: clients must stop waiting for it. */
export function markOverviewFailed(db: DB, versionId: string) {
  db.prepare(`UPDATE document_versions SET overview_status = 'failed' WHERE id = ? AND overview_status = 'pending'`).run(versionId);
}

/**
 * On startup, nothing is generating overviews, so a live version still marked
 * pending was interrupted (crash/restart) and would otherwise stay pending forever.
 */
export function failInterruptedOverviews(db: DB) {
  return Number(
    db
      .prepare(
        `UPDATE document_versions SET overview_status = 'failed'
          WHERE overview_status = 'pending' AND status IN ('ready', 'superseded')`,
      )
      .run().changes,
  );
}

const sampleRow = z.object({ heading: z.string(), text: z.string() });

/** Text sample for the document overview: first chunks plus an even spread through the rest. */
export function sampleVersionText(db: DB, versionId: string, maxChars: number) {
  const all = rows(
    sampleRow,
    "chunk sample",
    db.prepare(`SELECT heading, text FROM chunks WHERE version_id = ? ORDER BY ord`).all(versionId),
  );
  const total = all.reduce((s, r) => s + r.text.length, 0);
  if (total <= maxChars) return all;
  const head = Math.min(all.length, 6);
  const stride = Math.max(1, Math.ceil((all.length - head) / Math.max(1, Math.floor(maxChars / 1500) - head)));
  const picked = all.slice(0, head);
  for (let i = head; i < all.length; i += stride) {
    const r = all[i];
    if (r) picked.push(r);
  }
  return picked;
}
