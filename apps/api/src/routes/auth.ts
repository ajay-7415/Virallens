import { Router } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { dummyHash, hashPassword, verifyPassword } from "../auth/password.js";
import { SESSION_COOKIE, createSession, currentUser, destroySession, requireUser, sessionToken, setSessionCookie, uid } from "../auth/sessions.js";
import type { Ctx } from "../context.js";
import { HttpError, badRequest } from "../lib/errors.js";
import * as repo from "../repo.js";

const Credentials = z.object({
  email: z.string().trim().toLowerCase().pipe(z.email("Enter a valid email address.").max(254)),
  password: z.string().min(8, "Use at least 8 characters.").max(200),
});

export function authRoutes(ctx: Ctx) {
  const r = Router();
  const limiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: ctx.cfg.NODE_ENV === "test" ? 1000 : 30,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { error: { code: "rate_limited", message: "Too many attempts. Try again in a few minutes." } },
  });

  r.post("/signup", limiter, async (req, res) => {
    const body = Credentials.safeParse(req.body);
    if (!body.success) throw badRequest(body.error.issues[0]?.message ?? "Invalid input");
    const { email, password } = body.data;
    if (repo.findUserByEmail(ctx.db, email)) {
      throw new HttpError(409, "An account with this email already exists. Sign in instead.", "email_taken");
    }
    const userId = repo.createUser(ctx.db, email, await hashPassword(password));
    const s = createSession(ctx.db, userId);
    setSessionCookie(res, s.token, s.expiresAt, ctx.cfg.NODE_ENV === "production");
    res.status(201).json({ user: { id: userId, email } });
  });

  r.post("/login", limiter, async (req, res) => {
    const body = z.object({ email: z.string().trim().toLowerCase(), password: z.string() }).safeParse(req.body);
    if (!body.success) throw badRequest("Enter your email and password.");
    const user = repo.findUserByEmail(ctx.db, body.data.email);
    // Same work whether or not the account exists: no user-enumeration by timing.
    const ok = await verifyPassword(body.data.password, user?.passwordHash ?? (await dummyHash()));
    if (!user || !ok) throw new HttpError(401, "Email or password is incorrect.", "bad_credentials");
    const s = createSession(ctx.db, user.id);
    setSessionCookie(res, s.token, s.expiresAt, ctx.cfg.NODE_ENV === "production");
    res.json({ user: { id: user.id, email: user.email } });
  });

  r.post("/logout", (req, res) => {
    destroySession(ctx.db, sessionToken(req));
    res.clearCookie(SESSION_COOKIE, { path: "/" });
    res.json({ ok: true });
  });

  r.get("/me", (req, res) => {
    res.json({ user: req.user ? { id: req.user.userId, email: req.user.email } : null });
  });

  /** Delete the account and everything in it. Requires the password again. */
  r.delete("/account", requireUser, limiter, async (req, res) => {
    const body = z.object({ password: z.string() }).safeParse(req.body);
    const user = repo.findUserByEmail(ctx.db, currentUser(req).email);
    if (!body.success || !user || !(await verifyPassword(body.data.password, user.passwordHash))) {
      throw new HttpError(401, "Password is incorrect.", "bad_credentials");
    }
    const docs = repo.listDocuments(ctx.db, uid(req));
    await ctx.queue.discard(docs.flatMap((d) => [d.current?.id, d.pending?.id].filter((x): x is string => !!x)));
    repo.deleteUser(ctx.db, uid(req));
    res.clearCookie(SESSION_COOKIE, { path: "/" });
    res.json({ ok: true });
  });

  return r;
}
