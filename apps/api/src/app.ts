import crypto from "node:crypto";
import path from "node:path";
import cookieParser from "cookie-parser";
import express, { type NextFunction, type Request, type Response } from "express";
import helmet from "helmet";
import multer from "multer";
import { z } from "zod";
import { sessionMiddleware } from "./auth/sessions.js";
import type { Config } from "./config.js";
import type { Ctx } from "./context.js";
import { type DB, openDb } from "./db.js";
import { IngestQueue } from "./ingest/pipeline.js";
import { HttpError } from "./lib/errors.js";
import { log, withRequestId } from "./lib/log.js";
import { type AI, createAI } from "./rag/ai.js";
import { configureVectorCache } from "./rag/retrieve.js";
import { authRoutes } from "./routes/auth.js";
import { chatRoutes } from "./routes/chat.js";
import { documentRoutes } from "./routes/documents.js";

export const CSRF_HEADER = "x-doclens-csrf";

/** body-parser marks malformed JSON bodies with this type. */
const BodyParserError = z.object({ type: z.literal("entity.parse.failed") });
/** `req.route` is untyped in Express; we only read its path, for logs. */
const RoutePath = z.object({ path: z.string() });

export function createContext(cfg: Config, deps: { db?: DB; ai?: AI } = {}): Ctx {
  configureVectorCache(cfg.VECTOR_CACHE_MB);
  const db = deps.db ?? openDb(cfg.DATA_DIR);
  const ai = deps.ai ?? createAI(cfg);
  const queue = new IngestQueue(db, ai, path.join(cfg.DATA_DIR, "staging"));
  return { cfg, db, ai, queue };
}

export function createApp(ctx: Ctx) {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", "loopback"); // behind the Next.js rewrite proxy
  // Every log line written while handling this request carries its id; the
  // header lets a user's "it failed" be matched to that line. Always generated
  // here, never taken from the client (no log injection, no correlation games).
  app.use((_req, res, next) => {
    const requestId = crypto.randomUUID();
    res.setHeader("X-Request-Id", requestId);
    withRequestId(requestId, next);
  });
  app.use(helmet({ contentSecurityPolicy: false })); // JSON API; the web app sets its own CSP
  app.use(express.json({ limit: "256kb" }));
  app.use(cookieParser());
  app.use(sessionMiddleware(ctx.db));

  // CSRF: state-changing requests must carry a custom header. Browsers won't
  // attach one cross-site without a CORS preflight, which this API never grants.
  app.use((req, _res, next) => {
    const allowed = ["GET", "HEAD", "OPTIONS"].includes(req.method) || req.get(CSRF_HEADER) === "1";
    next(allowed ? undefined : new HttpError(403, "Missing CSRF header.", "csrf"));
  });

  app.get("/api/health", (_req, res) => {
    res.json({ ok: true });
  });
  app.use("/api/auth", authRoutes(ctx));
  app.use("/api/documents", documentRoutes(ctx));
  app.use("/api", chatRoutes(ctx));

  app.use("/api", (_req, _res, next) => {
    next(new HttpError(404, "Not found", "not_found"));
  });

  // Express recognises error middleware by its four-parameter arity, so _next must stay.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof multer.MulterError) {
      const msg =
        err.code === "LIMIT_FILE_SIZE" ? `That file is larger than ${ctx.cfg.MAX_UPLOAD_MB} MB.` : "Upload failed: " + err.code;
      return res.status(err.code === "LIMIT_FILE_SIZE" ? 413 : 400).json({ error: { code: "upload", message: msg } });
    }
    if (err instanceof HttpError) {
      return res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details } });
    }
    if (err instanceof Error && err.message === "Request aborted") {
      return res.status(400).json({ error: { code: "aborted", message: "The upload was interrupted. Please try again." } });
    }
    if (BodyParserError.safeParse(err).success) {
      return res.status(400).json({ error: { code: "bad_json", message: "Malformed JSON." } });
    }
    log.error("http.unhandled", {
      method: req.method,
      path: RoutePath.safeParse(req.route).data?.path ?? req.path,
      err: err instanceof Error ? `${err.name}: ${err.message.slice(0, 200)}` : "unknown",
    });
    res.status(500).json({ error: { code: "internal", message: "Something went wrong on our side. Please try again." } });
  });

  return app;
}
