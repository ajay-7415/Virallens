import { parentPort } from "node:worker_threads";
import { chunkBlocks } from "./chunk.js";
import { type Kind, extract } from "./extract.js";

/**
 * Runs in a worker thread: CPU-heavy parsing (pdf.js on a 300-page PDF can
 * take seconds) must never block the API's event loop for other users.
 */
export interface ExtractJob {
  id: number;
  kind: Kind;
  data: ArrayBuffer;
}

parentPort!.on("message", async (job: ExtractJob) => {
  try {
    const ex = await extract(job.kind, Buffer.from(job.data));
    const chunks = chunkBlocks(ex.blocks);
    parentPort!.postMessage({ id: job.id, ok: true, result: { chunks, pageCount: ex.pageCount, warnings: ex.warnings } });
  } catch (err) {
    const e = err as Error;
    parentPort!.postMessage({ id: job.id, ok: false, error: { name: e?.name ?? "Error", message: String(e?.message ?? e).slice(0, 300) } });
  }
});
