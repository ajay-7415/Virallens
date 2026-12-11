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

const shutdown = () => {
  server.close(async () => {
    await ctx.queue.close();
    ctx.db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 5000).unref();
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
