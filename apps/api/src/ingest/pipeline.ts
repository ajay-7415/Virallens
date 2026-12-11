import fs from "node:fs/promises";
import path from "node:path";
import type { DB } from "../db.js";
import { log } from "../lib/log.js";
import type { AI } from "../rag/ai.js";
import * as repo from "../repo.js";
import type { Kind } from "./extract.js";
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
    while (this.running < this.concurrency && this.queue.length) {
      const id = this.queue.shift()!;
      this.running++;
      this.process(id)
        .catch((err) => log.error("ingest.unhandled", { versionId: id, err: String(err) }))
        .finally(() => {
          this.running--;
          this.pump();
          if (this.running === 0 && this.queue.length === 0) this.idleWaiters.splice(0).forEach((r) => r());
        });
    }
  }

  private async process(versionId: string) {
    const job = jobs.getVersionForJob(this.db, versionId);
    const file = this.stagedPath(versionId);
    if (!job) return void (await this.cleanup(file)); // document deleted meanwhile
    const started = Date.now();
    jobs.setVersionStatus(this.db, versionId, "processing");

    try {
      const kind = (await fs.readFile(file + ".kind", "utf8")) as Kind;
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
        chunks.map((c, i) => ({ ...c, embedding: embeddings[i]! })),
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
          log.warn("ingest.overview_failed", { versionId, err: errClass(err) });
        }
      }
    } catch (err) {
      const message =
        err instanceof UserFacingError
          ? err.message
          : (err as Error)?.name === "AIUnavailableError"
            ? "The AI service is unavailable right now (quota or key problem), so this file couldn't be indexed. Try again later."
            : (err as Error)?.name === "PasswordException"
            ? "This PDF is password-protected. Remove the password and upload it again."
            : (err as Error)?.name === "TimeoutError"
              ? "This file took too long to process. If it's very large, try splitting it."
              : (err as Error)?.name === "InvalidPDFException"
              ? "This file isn't a valid PDF (it may be damaged)."
              : "Processing failed. Please try again; if it keeps failing, the file may be damaged or password-protected.";
      log.error("ingest.failed", { versionId, err: errClass(err) });
      if (jobs.getVersionForJob(this.db, versionId)) {
        jobs.setVersionStatus(this.db, versionId, "failed", { error: message });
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

/** Error class + message, never content. PDF.js messages are about structure, not text. */
const errClass = (err: unknown) => (err instanceof Error ? `${err.name}: ${err.message.slice(0, 200)}` : "unknown");
