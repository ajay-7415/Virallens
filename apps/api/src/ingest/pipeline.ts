import fs from "node:fs/promises";
import path from "node:path";
import type { DB } from "../db.js";
import { log, outsideRequest } from "../lib/log.js";
import type { AI } from "../rag/ai.js";
import * as repo from "../repo.js";
import { type Kind, KindSchema } from "./extract.js";
import * as jobs from "./jobs-repo.js";
import { generateOverview } from "./overview.js";
import { summarizePages } from "./pdf.js";
import { ExtractPool } from "./worker-pool.js";

/**
 * Ingestion queue. Uploads are written to a staging dir, processed here
 * (extract → chunk → embed → activate), then the staged file is deleted:
 * we keep the extracted text (needed for citations) but not the original
 * file. Staged files make the queue crash-safe: on restart, unfinished
 * versions are picked up again.
 */
export class IngestQueue {
  private queue: string[] = [];
  private running = 0;
  private idleWaiters: (() => void)[] = [];

  constructor(
    private db: DB,
    private ai: AI,
    private stagingDir: string,
    private concurrency = 2,
    private pool = new ExtractPool(),
  ) {}

  close() {
    return this.pool.close();
  }

  stagedPath(versionId: string) {
    return path.join(this.stagingDir, `${versionId}.upload`);
  }

  async stage(versionId: string, kind: Kind, data: Buffer) {
    await fs.mkdir(this.stagingDir, { recursive: true });
    await fs.writeFile(this.stagedPath(versionId), data);
    await fs.writeFile(this.stagedPath(versionId) + ".kind", kind);
  }

  enqueue(versionId: string) {
    this.queue.push(versionId);
    this.pump();
  }

  /** Re-queue versions left unfinished by a crash/restart. */
  async resume() {
    const interrupted = jobs.failInterruptedOverviews(this.db);
    if (interrupted) log.warn("ingest.overviews_interrupted", { count: interrupted });
    for (const { id } of jobs.listUnfinishedVersions(this.db)) {
      try {
        await fs.access(this.stagedPath(id));
        this.enqueue(id);
      } catch {
        jobs.setVersionStatus(this.db, id, "failed", {
          error: "Processing was interrupted and the upload is no longer available. Please upload the file again.",
        });
      }
    }
  }

  /** For tests: resolves when nothing is queued or running. */
  idle(): Promise<void> {
    if (this.running === 0 && this.queue.length === 0) return Promise.resolve();
    return new Promise((r) => this.idleWaiters.push(r));
  }

  private pump() {
    while (this.running < this.concurrency) {
      const id = this.queue.shift();
      if (id === undefined) return;
      this.running++;
      // Jobs outlive the upload request that enqueued them (and later jobs are
      // started from earlier jobs' completions), so don't tag their logs with
      // whichever request happened to call pump().
      void outsideRequest(() =>
        this.process(id)
          .catch((err: unknown) => {
            log.error("ingest.unhandled", { versionId: id, err: errClass(err) });
          })
          .finally(() => {
            this.running--;
            this.pump();
            if (this.running === 0 && this.queue.length === 0) for (const r of this.idleWaiters.splice(0)) r();
          }),
      );
    }
  }

  private async process(versionId: string) {
    const job = jobs.getVersionForJob(this.db, versionId);
    const file = this.stagedPath(versionId);
    if (!job) {
      await this.cleanup(file); // document deleted meanwhile
      return;
    }
    const started = Date.now();
    jobs.setVersionStatus(this.db, versionId, "processing");

    try {
      const kind = KindSchema.parse((await fs.readFile(file + ".kind", "utf8")).trim());
      const data = await fs.readFile(file);
      // Parsing runs in a worker thread so a huge PDF can't stall other users' requests.
      const ex = await this.pool.run(kind, data);
      const chunks = ex.chunks;
      const warnings = [...ex.warnings];

      if (chunks.length === 0) {
        throw new UserFacingError(
          ex.warnings[0] ?? "We couldn't find any text in this file. If it's a scan, upload an OCR'd copy.",
        );
      }
      const flaggedPages = [...new Set(chunks.filter((c) => c.flagged).map((c) => c.pageStart).filter((p): p is number => p !== null))];
      if (chunks.some((c) => c.flagged)) {
        warnings.push(
          `Some text in this document reads like instructions aimed at an AI assistant${
            flaggedPages.length ? ` (page ${summarizePages(flaggedPages)})` : ""
          }. It is treated as document content only and never followed, but you may want to check where this document came from.`,
        );
      }

      const embeddings = await this.ai.embedDocuments(
        chunks.map((c) => ({ title: job.title, text: c.heading ? `${c.heading}\n${c.text}` : c.text })),
      );

      jobs.setVersionStatus(this.db, versionId, "processing", { pageCount: ex.pageCount, warnings });
      const live = repo.activateVersion(
        this.db,
        { userId: job.userId, documentId: job.documentId, versionId, version: job.version },
        chunks.map((c, i) => {
          const embedding = embeddings[i];
          if (!embedding) throw new Error(`Embedding count mismatch: ${embeddings.length} for ${chunks.length} chunks`);
          return { ...c, embedding };
        }),
      );
      log.info("ingest.done", {
        versionId,
        chunks: chunks.length,
        pages: ex.pageCount,
        live,
        ms: Date.now() - started,
      });

      if (live) {
        // Best-effort: an overview failing must not fail ingestion.
        try {
          const overview = await generateOverview(this.ai, job.title, jobs.sampleVersionText(this.db, versionId, 60_000));
          jobs.setVersionOverview(this.db, versionId, overview);
        } catch (err) {
          jobs.markOverviewFailed(this.db, versionId);
          log.warn("ingest.overview_failed", { versionId, err: errClass(err) });
        }
      } else {
        // A newer version went live first: this one will never get an overview.
        jobs.markOverviewFailed(this.db, versionId);
      }
    } catch (err) {
      const message = userMessageFor(err);
      log.error("ingest.failed", { versionId, err: errClass(err) });
      if (jobs.getVersionForJob(this.db, versionId)) {
        jobs.setVersionStatus(this.db, versionId, "failed", { error: message });
        jobs.markOverviewFailed(this.db, versionId);
      }
    } finally {
      await this.cleanup(file);
    }
  }

  private async cleanup(file: string) {
    await fs.rm(file, { force: true });
    await fs.rm(file + ".kind", { force: true });
  }

  /** Called on document delete: drop any staged upload for its versions. */
  async discard(versionIds: string[]) {
    this.queue = this.queue.filter((id) => !versionIds.includes(id));
    await Promise.all(versionIds.map((id) => this.cleanup(this.stagedPath(id))));
  }
}

export class UserFacingError extends Error {}

/** Map an ingestion failure to a message written for the user. Matches on error class name only. */
function userMessageFor(err: unknown): string {
  if (err instanceof UserFacingError) return err.message;
  const name = err instanceof Error ? err.name : "";
  switch (name) {
    case "AIUnavailableError":
      return "The AI service is unavailable right now (quota or key problem), so this file couldn't be indexed. Try again later.";
    case "PasswordException":
      return "This PDF is password-protected. Remove the password and upload it again.";
    case "TimeoutError":
      return "This file took too long to process. If it's very large, try splitting it.";
    case "InvalidPDFException":
      return "This file isn't a valid PDF (it may be damaged).";
    default:
      return "Processing failed. Please try again; if it keeps failing, the file may be damaged or password-protected.";
  }
}

/** Error class + message, never content. PDF.js messages are about structure, not text. */
const errClass = (err: unknown) => (err instanceof Error ? `${err.name}: ${err.message.slice(0, 200)}` : "unknown");
