import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PDFDocument, StandardFonts } from "pdf-lib";
import request from "supertest";
import { CSRF_HEADER, createApp, createContext } from "../app.js";
import { loadConfig } from "../config.js";
import { openDb } from "../db.js";
import { FakeAI } from "../rag/ai.js";

export function makeTestApp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "doclens-test-"));
  const cfg = loadConfig({ AI_PROVIDER: "fake", NODE_ENV: "test", DATA_DIR: dir, EMBED_DIM: "256" });
  const ai = new FakeAI(256);
  const ctx = createContext(cfg, { db: openDb(dir, ":memory:"), ai });
  const app = createApp(ctx);
  return { app, ctx, ai, dir };
}

/** A logged-in supertest agent that sends the CSRF header on every request. */
export async function signedInAgent(app: ReturnType<typeof createApp>, email: string) {
  const agent = request.agent(app);
  const res = await agent.post("/api/auth/signup").set(CSRF_HEADER, "1").send({ email, password: "correct horse battery" });
  if (res.status !== 201) throw new Error(`signup failed: ${res.status} ${JSON.stringify(res.body)}`);
  return {
    agent,
    get: (url: string) => agent.get(url),
    post: (url: string) => agent.post(url).set(CSRF_HEADER, "1"),
    patch: (url: string) => agent.patch(url).set(CSRF_HEADER, "1"),
    del: (url: string) => agent.delete(url).set(CSRF_HEADER, "1"),
  };
}

/** Draw text at absolute positions: [x, y, text][] per page. */
export async function makePdf(pages: [number, number, string, number?][][]) {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (const items of pages) {
    const page = pdf.addPage([612, 792]);
    for (const [x, y, text, size] of items) page.drawText(text, { x, y, size: size ?? 11, font });
  }
  return Buffer.from(await pdf.save());
}
