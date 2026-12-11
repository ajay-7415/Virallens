import { Router } from "express";
import multer from "multer";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { requireUser, uid } from "../auth/sessions.js";
import type { Ctx } from "../context.js";
import { ACCEPTED, MIME, detectKind } from "../ingest/extract.js";
import { HttpError, badRequest, notFound } from "../lib/errors.js";
import { sha256 } from "../lib/ids.js";
import * as repo from "../repo.js";

const titleFromFilename = (name: string) =>
  name.replace(/\.[^.]+$/, "").replace(/[_]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 200) || "Untitled";

/** Multer decodes filenames as latin1; browsers send UTF-8. */
const fixFilename = (name: string) => {
  const utf8 = Buffer.from(name, "latin1").toString("utf8");
  return utf8.includes("�") ? name : utf8;
};

export function documentRoutes(ctx: Ctx) {
  const r = Router();
  r.use(requireUser);

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: ctx.cfg.MAX_UPLOAD_MB * 1024 * 1024, files: 1, fields: 5 },
  });
  const uploadLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: ctx.cfg.NODE_ENV === "test" ? 1000 : 100,
    keyGenerator: (req) => req.user!.userId,
    message: { error: { code: "rate_limited", message: "Upload limit reached. Try again later." } },
  });

  r.get("/", (req, res) => {
    res.json({ documents: repo.listDocuments(ctx.db, uid(req)) });
  });

  r.get("/:id", (req, res) => {
    const doc = repo.getDocument(ctx.db, uid(req), req.params.id);
    if (!doc) throw notFound("Document not found");
    res.json({ document: doc });
  });

  r.get("/:id/passages/:chunkId", (req, res) => {
    const chunkId = Number(req.params.chunkId);
    if (!Number.isInteger(chunkId)) throw notFound("Passage not found");
    const passage = repo.getPassage(ctx.db, uid(req), req.params.id, chunkId);
    if (!passage) {
      throw notFound(
        repo.getDocument(ctx.db, uid(req), req.params.id)
          ? "This passage came from a version of the document that has since been replaced."
          : "This document has been deleted.",
      );
    }
    res.json({ passage });
  });

  /**
   * Upload a new document, or a new version of an existing one
   * (replaceDocumentId). Uploading a file whose name matches an existing
   * document without saying which you mean returns 409 so the UI can ask
   * "new version or separate document?". We never silently guess.
   */
  r.post("/", uploadLimiter, upload.single("file"), async (req, res) => {
    const userId = uid(req);
    if (!req.file) throw badRequest(`Choose a file to upload (${ACCEPTED}).`);
    const fields = z
      .object({
        replaceDocumentId: z.string().uuid().optional(),
        keepBoth: z.enum(["true", "false"]).optional(),
      })
      .safeParse(req.body);
    if (!fields.success) throw badRequest("Invalid upload options.");

    const filename = fixFilename(req.file.originalname).slice(0, 255);
    const kind = detectKind(filename, req.file.buffer);
    if (!kind) throw new HttpError(415, `Unsupported file type. Upload ${ACCEPTED}.`, "unsupported_type");
    const meta = { filename, mimeType: MIME[kind], sizeBytes: req.file.size, sha256: sha256(req.file.buffer) };

    let created: { documentId: string; versionId: string; version: number };
    const replaceId = fields.data.replaceDocumentId;
    if (replaceId) {
      if (repo.findVersionBySha(ctx.db, userId, replaceId, meta.sha256)) {
        throw new HttpError(409, "This exact file is already the current (or processing) version.", "duplicate_file");
      }
      const v = repo.addVersion(ctx.db, userId, replaceId, meta);
      if (!v) throw notFound("Document not found");
      created = v;
    } else {
      const title = titleFromFilename(filename);
      const existing = repo.listDocuments(ctx.db, userId).find((d) => d.title.toLowerCase() === title.toLowerCase());
      if (existing && fields.data.keepBoth !== "true") {
        throw new HttpError(409, `You already have a document called "${existing.title}".`, "duplicate_title", {
          existingDocumentId: existing.id,
          title: existing.title,
        });
      }
      created = repo.createDocument(ctx.db, userId, title, meta);
    }

    await ctx.queue.stage(created.versionId, kind, req.file.buffer);
    ctx.queue.enqueue(created.versionId);
    res.status(202).json({ ...created, document: repo.getDocument(ctx.db, userId, created.documentId) });
  });

  r.patch("/:id", (req, res) => {
    const body = z.object({ title: z.string().trim().min(1).max(200) }).safeParse(req.body);
    if (!body.success) throw badRequest("Title must be 1-200 characters.");
    if (!repo.renameDocument(ctx.db, uid(req), req.params.id, body.data.title)) throw notFound("Document not found");
    res.json({ document: repo.getDocument(ctx.db, uid(req), req.params.id) });
  });

  r.delete("/:id", async (req, res) => {
    const doc = repo.getDocument(ctx.db, uid(req), req.params.id);
    if (!doc) throw notFound("Document not found");
    await ctx.queue.discard(doc.versions.map((v) => v.id));
    repo.deleteDocument(ctx.db, uid(req), doc.id);
    res.json({ ok: true });
  });

  return r;
}
