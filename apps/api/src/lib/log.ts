import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Structured logger. Rule: never pass document text, chunk text, questions or
 * answers in here. Log ids, counts, timings and error classes only.
 */
type Fields = Record<string, string | number | boolean | null | undefined>;

/**
 * Per-request id, set by app.ts for the lifetime of each HTTP request, so
 * every log line a request produces (routes, chat, AI retries) can be tied
 * together. It is a random UUID, never derived from user input.
 */
const requestScope = new AsyncLocalStorage<{ requestId: string }>();

export function withRequestId<T>(requestId: string, fn: () => T): T {
  return requestScope.run({ requestId }, fn);
}

/** Run background work (the ingest queue) detached from whichever request started it. */
export function outsideRequest<T>(fn: () => T): T {
  return requestScope.exit(fn);
}

function emit(level: "info" | "warn" | "error", msg: string, fields?: Fields) {
  if (process.env.NODE_ENV === "test" && level === "info") return;
  const requestId = requestScope.getStore()?.requestId;
  const line = JSON.stringify({ t: new Date().toISOString(), level, msg, ...(requestId ? { requestId } : {}), ...fields });
  if (level === "error") console.error(line);
  else console.log(line);
}

export const log = {
  info: (msg: string, f?: Fields) => {
    emit("info", msg, f);
  },
  warn: (msg: string, f?: Fields) => {
    emit("warn", msg, f);
  },
  error: (msg: string, f?: Fields) => {
    emit("error", msg, f);
  },
};
