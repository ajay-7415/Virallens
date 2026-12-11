import crypto from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import type { DB } from "../db.js";
import { unauthorized } from "../lib/errors.js";
import { now, sha256 } from "../lib/ids.js";

export const SESSION_COOKIE = "dl_session";
const TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Sessions are opaque random tokens; the DB stores only their SHA-256, so a DB leak yields no live sessions. */
export function createSession(db: DB, userId: string) {
  const token = crypto.randomBytes(32).toString("base64url");
  const expiresAt = now() + TTL_MS;
  db.prepare(`INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)`).run(
    sha256(token),
    userId,
    expiresAt,
    now(),
  );
  return { token, expiresAt };
}

export function destroySession(db: DB, token: string | undefined) {
  if (token) db.prepare(`DELETE FROM sessions WHERE token_hash = ?`).run(sha256(token));
}

export function lookupSession(db: DB, token: string | undefined): { userId: string; email: string } | null {
  if (!token) return null;
  const row = db
    .prepare(
      `SELECT s.user_id AS userId, u.email AS email, s.expires_at AS expiresAt
         FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ?`,
    )
    .get(sha256(token)) as { userId: string; email: string; expiresAt: number } | undefined;
  if (!row) return null;
  if (row.expiresAt < now()) {
    destroySession(db, token);
    return null;
  }
  return { userId: row.userId, email: row.email };
}

export function setSessionCookie(res: Response, token: string, expiresAt: number, secure: boolean) {
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure,
    path: "/",
    expires: new Date(expiresAt),
  });
}

declare module "express-serve-static-core" {
  interface Request {
    user?: { userId: string; email: string };
  }
}

export function sessionMiddleware(db: DB) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const user = lookupSession(db, req.cookies?.[SESSION_COOKIE]);
    if (user) req.user = user;
    next();
  };
}

export function requireUser(req: Request, _res: Response, next: NextFunction) {
  if (!req.user) return next(unauthorized());
  next();
}

/** The authenticated user's id. Only call behind requireUser. */
export function uid(req: Request): string {
  if (!req.user) throw unauthorized();
  return req.user.userId;
}
