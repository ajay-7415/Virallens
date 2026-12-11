import { Router } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { requireUser, uid } from "../auth/sessions.js";
import type { Ctx } from "../context.js";
import { badRequest, notFound } from "../lib/errors.js";
import { ask } from "../rag/chat.js";
import * as repo from "../repo.js";

const Ask = z.object({
  conversationId: z.string().uuid().optional(),
  question: z.string().trim().min(1, "Ask a question.").max(4000, "Keep questions under 4,000 characters."),
  documentIds: z.array(z.string().uuid()).max(200).optional(),
});

export function chatRoutes(ctx: Ctx) {
  const r = Router();
  r.use(requireUser);

  const askLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: ctx.cfg.NODE_ENV === "test" ? 1000 : 20,
    keyGenerator: (req) => req.user!.userId,
    message: { error: { code: "rate_limited", message: "You're asking very quickly. Wait a moment and try again." } },
  });

  r.get("/conversations", (req, res) => {
    res.json({ conversations: repo.listConversations(ctx.db, uid(req)) });
  });

  r.get("/conversations/:id", (req, res) => {
    const conv = repo.getConversation(ctx.db, uid(req), req.params.id);
    if (!conv) throw notFound("Conversation not found");
    res.json({ conversation: conv });
  });

  r.delete("/conversations/:id", (req, res) => {
    if (!repo.deleteConversation(ctx.db, uid(req), req.params.id)) throw notFound("Conversation not found");
    res.json({ ok: true });
  });

  r.post("/chat", askLimiter, async (req, res) => {
    const body = Ask.safeParse(req.body);
    if (!body.success) throw badRequest(body.error.issues[0]?.message ?? "Invalid request");
    res.json(await ask(ctx.db, ctx.ai, uid(req), body.data));
  });

  return r;
}
