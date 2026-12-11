import os from "node:os";
import { Worker } from "node:worker_threads";
import type { Chunk } from "./chunk.js";
import type { Kind } from "./extract.js";

export interface ExtractResult {
  chunks: Chunk[];
  pageCount: number | null;
  warnings: string[];
}

/** What extract-worker.ts posts back for each job. */
export type WorkerReply =
  | { id: number; ok: true; result: ExtractResult }
  | { id: number; ok: false; error: { name: string; message: string } };

interface Task {
  id: number;
  kind: Kind;
  data: Buffer;
  resolve: (r: ExtractResult) => void;
  reject: (e: Error) => void;
}

interface Slot {
  worker: Worker;
  task: Task | null;
  timer: NodeJS.Timeout | null;
}

/** Error re-created from the worker, keeping the name (e.g. PasswordException) the pipeline maps to a user message. */
export class WorkerError extends Error {
  constructor(name: string, message: string) {
    super(message);
    this.name = name;
  }
}

/**
 * Fixed-size pool of extraction workers. A worker that crashes or exceeds
 * the time limit (a hostile or pathological PDF) is terminated and replaced;
 * only that one upload fails.
 */
export class ExtractPool {
  private slots: Slot[] = [];
  private queue: Task[] = [];
  private nextId = 1;
  private closed = false;
  private readonly newWorker: () => Worker;

  constructor(
    private size = Math.max(1, Math.min(4, os.availableParallelism() - 1)),
    private timeoutMs = 120_000,
  ) {
    const isTs = import.meta.url.endsWith(".ts");
    const entry = new URL(`./extract-worker.${isTs ? "ts" : "js"}`, import.meta.url);
    if (!isTs) {
      this.newWorker = () => new Worker(entry);
      return;
    }
    // In dev/test the source is TypeScript. `execArgv: ["--import", "tsx"]`
    // is silently ignored by worker threads on Node 22 (it only works on 24+),
    // so register tsx from inside the worker before importing the entry.
    const tsxApi = import.meta.resolve("tsx/esm/api");
    const boot = `import(${JSON.stringify(tsxApi)}).then((m) => { m.register(); return import(${JSON.stringify(entry.href)}); });`;
    this.newWorker = () => new Worker(boot, { eval: true });
  }

  run(kind: Kind, data: Buffer): Promise<ExtractResult> {
    if (this.closed) return Promise.reject(new Error("Extraction pool is closed"));
    return new Promise((resolve, reject) => {
      this.queue.push({ id: this.nextId++, kind, data, resolve, reject });
      this.dispatch();
    });
  }

  async close() {
    this.closed = true;
    for (const t of this.queue.splice(0)) t.reject(new Error("Extraction pool is closed"));
    await Promise.all(this.slots.map((s) => s.worker.terminate()));
    this.slots = [];
  }

  private spawn(): Slot {
    const slot: Slot = { worker: this.newWorker(), task: null, timer: null };
    slot.worker.unref();
    slot.worker.on("message", (msg: WorkerReply) => {
      const t = slot.task;
      if (!t || t.id !== msg.id) return;
      this.finish(slot);
      if (msg.ok) t.resolve(msg.result);
      else t.reject(new WorkerError(msg.error.name, msg.error.message));
    });
    slot.worker.on("error", (err) => {
      this.fail(slot, err instanceof Error ? err : new Error(String(err)));
    });
    slot.worker.on("exit", (code) => {
      if (slot.task) this.fail(slot, new Error(`Extraction worker exited (${code})`));
      else this.slots = this.slots.filter((s) => s !== slot);
    });
    this.slots.push(slot);
    return slot;
  }

  private dispatch() {
    while (this.queue.length) {
      const slot = this.slots.find((s) => !s.task) ?? (this.slots.length < this.size ? this.spawn() : null);
      if (!slot) return;
      const task = this.queue.shift();
      if (!task) return;
      slot.task = task;
      slot.timer = setTimeout(() => {
        this.fail(slot, new WorkerError("TimeoutError", `Extraction took longer than ${this.timeoutMs / 1000}s`));
      }, this.timeoutMs);
      // Copy into a standalone ArrayBuffer and transfer it (no second copy across threads).
      const ab = task.data.buffer.slice(task.data.byteOffset, task.data.byteOffset + task.data.byteLength) as ArrayBuffer;
      slot.worker.postMessage({ id: task.id, kind: task.kind, data: ab }, [ab]);
    }
  }

  private finish(slot: Slot) {
    if (slot.timer) clearTimeout(slot.timer);
    slot.timer = null;
    slot.task = null;
    queueMicrotask(() => {
      this.dispatch();
    });
  }

  /** Task failed hard: reject it, kill the worker (it may be wedged), let dispatch spawn a fresh one. */
  private fail(slot: Slot, err: Error) {
    const t = slot.task;
    if (slot.timer) clearTimeout(slot.timer);
    slot.task = null;
    this.slots = this.slots.filter((s) => s !== slot);
    void slot.worker.terminate();
    t?.reject(err);
    queueMicrotask(() => {
      this.dispatch();
    });
  }
}
