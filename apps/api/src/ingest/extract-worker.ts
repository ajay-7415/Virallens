import { parentPort } from "node:worker_threads";
import { chunkBlocks } from "./chunk.js";
import { type Kind, extract } from "./extract.js";
import type { WorkerReply } from "./worker-pool.js";

/**
 * Runs in a worker thread: CPU-heavy parsing (pdf.js on a 300-page PDF can
 * take seconds) must never block the API's event loop for other users.
 */
export interface ExtractJob {
  id: number;
  kind: Kind;
  data: ArrayBuffer;
}

const port = parentPort;
if (!port) throw new Error("extract-worker must run as a worker thread");

async function handle(job: ExtractJob): Promise<WorkerReply> {
  try {
    const ex = await extract(job.kind, Buffer.from(job.data));
    const chunks = chunkBlocks(ex.blocks);
    return { id: job.id, ok: true, result: { chunks, pageCount: ex.pageCount, warnings: ex.warnings } };
  } catch (err) {
    // Name + message only: the pipeline maps the name to a user message and
    // logs the class. PDF.js messages describe structure, not document text.
    const e = err instanceof Error ? err : new Error(String(err));
    return { id: job.id, ok: false, error: { name: e.name, message: e.message.slice(0, 300) } };
  }
}

port.on("message", (job: ExtractJob) => {
  void handle(job).then((reply) => {
    port.postMessage(reply);
  });
});
