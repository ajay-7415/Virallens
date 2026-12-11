import { createApp, createContext } from "./app.js";
import { loadConfig } from "./config.js";
import { log } from "./lib/log.js";

const cfg = loadConfig();
const ctx = createContext(cfg);
const app = createApp(ctx);

await ctx.queue.resume();
const server = app.listen(cfg.API_PORT, "127.0.0.1", () => {
  log.info("api.listening", { port: cfg.API_PORT, chatModel: cfg.GEMINI_CHAT_MODEL, embedModel: cfg.GEMINI_EMBED_MODEL });
});

const SHUTDOWN_GRACE_MS = 5000;
let shuttingDown = false;

const shutdown = (signal: NodeJS.Signals) => {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info("api.shutdown", { signal });
  server.close(() => {
    ctx.queue
      .close()
      .then(() => {
        ctx.db.close();
        process.exit(0);
      })
      .catch((err: unknown) => {
        log.error("api.shutdown_failed", { err: err instanceof Error ? err.name : "unknown" });
        process.exit(1);
      });
  });
  // A shutdown that hangs (open keep-alive sockets, a wedged worker) is a
  // failure: exit non-zero so supervisors and CI see it as one.
  setTimeout(() => {
    log.warn("api.shutdown_forced", { afterMs: SHUTDOWN_GRACE_MS });
    process.exit(1);
  }, SHUTDOWN_GRACE_MS).unref();
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
