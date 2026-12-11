import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import * as repo from "./repo.js";
import { makePdf, makeTestApp, signedInAgent } from "./test/helpers.js";

type Harness = ReturnType<typeof makeTestApp>;
type Agent = Awaited<ReturnType<typeof signedInAgent>>;

async function upload(a: Agent, h: Harness, name: string, content: string | Buffer, fields: Record<string, string> = {}) {
  let req = a.post("/api/documents");
  for (const [k, v] of Object.entries(fields)) req = req.field(k, v);
  const res = await req.attach("file", Buffer.isBuffer(content) ? content : Buffer.from(content), name);
  await h.ctx.queue.idle();
  return res;
}

const ask = (a: Agent, question: string, extra: object = {}) => a.post("/api/chat").send({ question, ...extra });

/** Every piece of text still stored anywhere a user could reach it. */
function allStoredText(h: Harness) {
  const rows = h.ctx.db
    .prepare(
      `SELECT text AS t FROM chunks UNION ALL SELECT content FROM messages UNION ALL SELECT citations FROM messages
       UNION ALL SELECT overview FROM document_versions WHERE overview IS NOT NULL`,
    )
    .all() as { t: string }[];
  return rows.map((r) => r.t).join("\n");
}

describe("auth", () => {
  it("signs up, reads the session, logs out", async () => {
    const h = makeTestApp();
    const a = await signedInAgent(h.app, "a@example.com");
    expect((await a.get("/api/auth/me")).body.user.email).toBe("a@example.com");
    await a.post("/api/auth/logout");
    expect((await a.get("/api/auth/me")).body.user).toBeNull();
    expect((await a.get("/api/documents")).status).toBe(401);
  });

  it("rejects duplicate emails, weak passwords and wrong passwords", async () => {
    const h = makeTestApp();
    await signedInAgent(h.app, "a@example.com");
    const csrf = { "x-doclens-csrf": "1" };
    expect((await request(h.app).post("/api/auth/signup").set(csrf).send({ email: "A@example.com", password: "longenough1" })).status).toBe(409);
    expect((await request(h.app).post("/api/auth/signup").set(csrf).send({ email: "b@example.com", password: "short" })).status).toBe(400);
    expect((await request(h.app).post("/api/auth/login").set(csrf).send({ email: "a@example.com", password: "wrong password" })).status).toBe(401);
    expect((await request(h.app).post("/api/auth/login").set(csrf).send({ email: "nobody@example.com", password: "whatever12" })).status).toBe(401);
  });

  it("requires the CSRF header on state-changing requests", async () => {
    const h = makeTestApp();
    const a = await signedInAgent(h.app, "a@example.com");
    expect((await a.agent.post("/api/chat").send({ question: "hi" })).status).toBe(403);
  });

  it("stores only a hash of the session token", async () => {
    const h = makeTestApp();
    const res = await request(h.app).post("/api/auth/signup").set("x-doclens-csrf", "1").send({ email: "c@example.com", password: "longenough1" });
    const token = /dl_session=([^;]+)/.exec(res.headers["set-cookie"]![0]!)![1]!;
    const rows = h.ctx.db.prepare(`SELECT token_hash FROM sessions`).all() as { token_hash: string }[];
    expect(rows.map((r) => r.token_hash)).not.toContain(token);
    expect(res.headers["set-cookie"]![0]).toMatch(/HttpOnly/i);
  });
});

describe("upload → ask → cited answer", () => {
  it("answers from the document with a verified citation", async () => {
    const h = makeTestApp();
    const a = await signedInAgent(h.app, "a@example.com");
    const up = await upload(a, h, "handbook.md", "# Leave\n\nEmployees receive 25 days of annual leave per year.\n");
    expect(up.status).toBe(202);
    const docs = (await a.get("/api/documents")).body.documents;
    expect(docs[0].current.status).toBe("ready");
    expect(docs[0].current.overview.summary).toBeTruthy();

    const res = await ask(a, "How many days of annual leave?");
    expect(res.status).toBe(200);
    const m = res.body.assistantMessage;
    expect(m.status).toBe("answered");
    expect(m.citations[0]).toMatchObject({ verified: true, title: "handbook", version: 1 });
    expect(m.citations[0].quote).toContain("25 days");

    const conv = (await a.get(`/api/conversations/${res.body.conversationId}`)).body.conversation;
    expect(conv.messages.map((x: { role: string }) => x.role)).toEqual(["user", "assistant"]);

    // The full passage behind a citation can be opened, by its owner only.
    const c = m.citations[0];
    const passage = (await a.get(`/api/documents/${c.documentId}/passages/${c.chunkId}`)).body.passage;
    expect(passage).toMatchObject({ isCurrent: true, version: 1 });
    expect(passage.text).toContain("25 days of annual leave");
    const b = await signedInAgent(h.app, "b@example.com");
    expect((await b.get(`/api/documents/${c.documentId}/passages/${c.chunkId}`)).status).toBe(404);
  });

  it("says so (without calling the model) when there are no documents", async () => {
    const h = makeTestApp();
    let called = false;
    h.ai.generateHandler = () => {
      called = true;
      return {};
    };
    const a = await signedInAgent(h.app, "a@example.com");
    const res = await ask(a, "anything?");
    expect(res.body.assistantMessage.status).toBe("not_found");
    expect(called).toBe(false);
  });

  it("flags a fabricated citation instead of presenting it as fact", async () => {
    const h = makeTestApp();
    const a = await signedInAgent(h.app, "a@example.com");
    await upload(a, h, "policy.txt", "Remote work is allowed two days per week.");
    h.ai.generateHandler = () => ({
      status: "answered",
      answer: "Remote work is unlimited [1].",
      citations: [{ id: 1, source: "S1", quote: "Remote work is unlimited." }],
    });
    const m = (await ask(a, "How much remote work?")).body.assistantMessage;
    expect(m.status).toBe("unverified");
    expect(m.citations[0].verified).toBe(false);
  });

  it("returns an honest error, not a guess, when the model call fails", async () => {
    const h = makeTestApp();
    const a = await signedInAgent(h.app, "a@example.com");
    await upload(a, h, "policy.txt", "Remote work is allowed two days per week.");
    h.ai.generateHandler = () => {
      throw new Error("boom");
    };
    const m = (await ask(a, "How much remote work?")).body.assistantMessage;
    expect(m.status).toBe("error");
  });

  it("indexes a PDF table and cites the page", async () => {
    const h = makeTestApp();
    const a = await signedInAgent(h.app, "a@example.com");
    const pdf = await makePdf([
      [[72, 700, "Intro page."]],
      [
        [72, 700, "Plan"], [250, 700, "Monthly"], [350, 700, "Annual"],
        [72, 685, "Basic"], [250, 685, "$10"], [350, 685, "$100"],
        [72, 670, "Enterprise"], [250, 670, "$99"], [350, 670, "$990"],
      ],
    ]);
    await upload(a, h, "pricing.pdf", pdf);
    const doc = (await a.get("/api/documents")).body.documents[0];
    expect(doc.current).toMatchObject({ status: "ready", pageCount: 2 });
    const chunks = h.ctx.db.prepare(`SELECT text, page_end AS p FROM chunks`).all() as { text: string; p: number }[];
    expect(chunks.some((c) => c.text.includes("| Enterprise | $99 | $990 |") && c.p === 2)).toBe(true);
  });

  it("rejects unsupported and spoofed files", async () => {
    const h = makeTestApp();
    const a = await signedInAgent(h.app, "a@example.com");
    const res = await a.post("/api/documents").attach("file", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0]), "photo.pdf");
    expect(res.status).toBe(415);
  });

  it("marks a scanned (no text) PDF as failed with a clear reason", async () => {
    const h = makeTestApp();
    const a = await signedInAgent(h.app, "a@example.com");
    await upload(a, h, "scan.pdf", await makePdf([[], []]));
    const doc = (await a.get("/api/documents")).body.documents[0];
    expect(doc.pending.status).toBe("failed");
    expect(doc.pending.error).toMatch(/no text layer/);
  });
});

describe("tenant isolation", () => {
  let h: Harness;
  let alice: Agent;
  let bob: Agent;
  let docId: string;
  let convId: string;

  beforeEach(async () => {
    h = makeTestApp();
    alice = await signedInAgent(h.app, "alice@example.com");
    bob = await signedInAgent(h.app, "bob@example.com");
    const up = await upload(alice, h, "secret.txt", "Project Falcon launch date is 14 March. Budget is 2.4 million.");
    docId = up.body.documentId;
    convId = (await ask(alice, "When is Project Falcon launching?")).body.conversationId;
  });

  it("hides other users' documents and conversations behind 404s", async () => {
    expect((await bob.get("/api/documents")).body.documents).toEqual([]);
    expect((await bob.get(`/api/documents/${docId}`)).status).toBe(404);
    expect((await bob.patch(`/api/documents/${docId}`).send({ title: "x" })).status).toBe(404);
    expect((await bob.del(`/api/documents/${docId}`)).status).toBe(404);
    expect((await bob.get("/api/conversations")).body.conversations).toEqual([]);
    expect((await bob.get(`/api/conversations/${convId}`)).status).toBe(404);
    expect((await bob.del(`/api/conversations/${convId}`)).status).toBe(404);
    expect((await bob.post("/api/chat").send({ question: "hi", conversationId: convId })).status).toBe(404);
    expect((await bob.post("/api/documents").field("replaceDocumentId", docId).attach("file", Buffer.from("x y z"), "a.txt")).status).toBe(404);
  });

  it("never retrieves another user's text, even when filtering by their document id", async () => {
    await upload(bob, h, "bob.txt", "Bob's notes about gardening and tomatoes.");
    let seen = "";
    h.ai.generateHandler = (o) => {
      seen += o.prompt;
      return { status: "not_found", answer: "no", citations: [] };
    };
    await ask(bob, "Project Falcon launch date budget");
    await ask(bob, "Project Falcon launch date budget", { documentIds: [docId] });
    expect(seen).not.toContain("Falcon launch date is");
    expect(seen).not.toContain("2.4 million");
  });
});

describe("versioning", () => {
  it("answers only from the newest version once it is ready", async () => {
    const h = makeTestApp();
    const a = await signedInAgent(h.app, "a@example.com");
    const v1 = await upload(a, h, "fees.txt", "The late fee is 5 percent of the invoice.");
    const id = v1.body.documentId;

    // Same name without saying what we mean: the API asks rather than guesses.
    const clash = await upload(a, h, "fees.txt", "The late fee is 8 percent of the invoice.");
    expect(clash.status).toBe(409);
    expect(clash.body.error.code).toBe("duplicate_title");

    const v2 = await upload(a, h, "fees.txt", "The late fee is 8 percent of the invoice.", { replaceDocumentId: id });
    expect(v2.body.version).toBe(2);

    const doc = (await a.get(`/api/documents/${id}`)).body.document;
    expect(doc.versions.map((v: { version: number; status: string }) => [v.version, v.status])).toEqual([
      [2, "ready"],
      [1, "superseded"],
    ]);
    expect(allStoredText(h)).not.toContain("5 percent");

    let prompt = "";
    h.ai.generateHandler = (o) => {
      prompt = o.prompt;
      return { status: "answered", answer: "8 percent [1].", citations: [{ id: 1, source: "S1", quote: "The late fee is 8 percent" }] };
    };
    const m = (await ask(a, "What is the late fee?")).body.assistantMessage;
    expect(prompt).toContain("8 percent");
    expect(prompt).not.toContain("5 percent");
    expect(m.citations[0]).toMatchObject({ version: 2, verified: true });
  });

  it("keeps the old version live if the new one fails", async () => {
    const h = makeTestApp();
    const a = await signedInAgent(h.app, "a@example.com");
    const id = (await upload(a, h, "fees.txt", "The late fee is 5 percent.")).body.documentId;
    await upload(a, h, "fees.pdf", await makePdf([[]]), { replaceDocumentId: id });
    const doc = (await a.get("/api/documents")).body.documents[0];
    expect(doc.current).toMatchObject({ version: 1, status: "ready" });
    expect(doc.pending).toMatchObject({ version: 2, status: "failed" });
    expect(allStoredText(h)).toContain("5 percent");
  });

  it("ignores an older version that finishes after a newer one went live", async () => {
    const h = makeTestApp();
    const a = await signedInAgent(h.app, "a@example.com");
    const id = (await upload(a, h, "fees.txt", "Version one text.")).body.documentId;
    const userId = (h.ctx.db.prepare(`SELECT id FROM users`).get() as { id: string }).id;
    const v2 = repo.addVersion(h.ctx.db, userId, id, { filename: "f", mimeType: "text/plain", sizeBytes: 1, sha256: "x2" })!;
    const v3 = repo.addVersion(h.ctx.db, userId, id, { filename: "f", mimeType: "text/plain", sizeBytes: 1, sha256: "x3" })!;
    const chunk = (t: string) => [{ ord: 0, pageStart: null, pageEnd: null, heading: "", text: t, flagged: false, embedding: new Float32Array(256) }];
    expect(repo.activateVersion(h.ctx.db, { userId, ...v3, documentId: id }, chunk("Version three text."))).toBe(true);
    expect(repo.activateVersion(h.ctx.db, { userId, ...v2, documentId: id }, chunk("Version two text."))).toBe(false);
    const text = allStoredText(h);
    expect(text).toContain("Version three");
    expect(text).not.toContain("Version two");
    expect(text).not.toContain("Version one");
  });

  it("refuses to re-upload the identical file as a new version", async () => {
    const h = makeTestApp();
    const a = await signedInAgent(h.app, "a@example.com");
    const id = (await upload(a, h, "a.txt", "Same content.")).body.documentId;
    const res = await upload(a, h, "a.txt", "Same content.", { replaceDocumentId: id });
    expect(res.body.error.code).toBe("duplicate_file");
  });
});

describe("deletion", () => {
  it("removes the document, its index entries and every answer derived from it", async () => {
    const h = makeTestApp();
    const a = await signedInAgent(h.app, "a@example.com");
    const keep = (await upload(a, h, "keep.txt", "Unrelated note about parking permits.")).body.documentId;
    const id = (await upload(a, h, "merger.txt", "The Zephyr acquisition closes on 30 June for 812 million.")).body.documentId;
    const res = await ask(a, "When does the Zephyr acquisition close?");
    expect(res.body.assistantMessage.citations[0].quote).toContain("Zephyr");

    expect((await a.del(`/api/documents/${id}`)).status).toBe(200);
    expect((await a.get(`/api/documents/${id}`)).status).toBe(404);

    const text = allStoredText(h);
    expect(text).not.toContain("Zephyr acquisition closes");
    expect(text).not.toContain("812 million");
    const fts = h.ctx.db.prepare(`SELECT count(*) AS n FROM chunks_fts WHERE chunks_fts MATCH '"zephyr"'`).get() as { n: number };
    expect(fts.n).toBe(0);

    const conv = (await a.get(`/api/conversations/${res.body.conversationId}`)).body.conversation;
    const assistant = conv.messages.find((m: { role: string }) => m.role === "assistant");
    expect(assistant).toMatchObject({ status: "redacted", content: repo.REDACTED_ANSWER, citations: [] });

    // Other documents are untouched.
    expect((await a.get(`/api/documents/${keep}`)).status).toBe(200);
    expect(text).toContain("parking permits");
  });

  it("deletes the account and everything in it", async () => {
    const h = makeTestApp();
    const a = await signedInAgent(h.app, "a@example.com");
    await upload(a, h, "x.txt", "Highly specific phrase quokka.");
    await ask(a, "quokka?");
    expect((await a.del("/api/auth/account").send({ password: "wrong" })).status).toBe(401);
    expect((await a.del("/api/auth/account").send({ password: "correct horse battery" })).status).toBe(200);
    for (const t of ["users", "documents", "document_versions", "chunks", "conversations", "messages", "sessions"]) {
      expect((h.ctx.db.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n).toBe(0);
    }
  });
});

describe("document overviews", () => {
  it("marks the overview ready once it is written", async () => {
    const h = makeTestApp();
    const a = await signedInAgent(h.app, "a@example.com");
    await upload(a, h, "a.md", "# Leave\n\nEmployees receive 25 days of annual leave.\n");
    const cur = (await a.get("/api/documents")).body.documents[0].current;
    expect(cur.overviewStatus).toBe("ready");
    expect(cur.overview.summary).toBeTruthy();
  });

  it("marks the overview failed (not pending forever) when generation fails, and the document still answers", async () => {
    const h = makeTestApp();
    const a = await signedInAgent(h.app, "a@example.com");
    // Ingestion's only generate call is the overview; embeddings are separate.
    h.ai.generateHandler = () => {
      throw new Error("overview model down");
    };
    await upload(a, h, "a.md", "# Leave\n\nEmployees receive 25 days of annual leave.\n");
    h.ai.generateHandler = undefined;
    const cur = (await a.get("/api/documents")).body.documents[0].current;
    expect(cur).toMatchObject({ status: "ready", overview: null, overviewStatus: "failed" });
    expect((await ask(a, "How many days of annual leave?")).body.assistantMessage.status).toBe("answered");
  });

  it("on restart, fails overviews that were interrupted mid-generation", async () => {
    const h = makeTestApp();
    const a = await signedInAgent(h.app, "a@example.com");
    await upload(a, h, "a.md", "Some text.");
    // Simulate a crash after the version went live but before its overview was saved.
    h.ctx.db.prepare(`UPDATE document_versions SET overview = NULL, overview_status = 'pending'`).run();
    expect((await a.get("/api/documents")).body.documents[0].current.overviewStatus).toBe("pending");
    await h.ctx.queue.resume();
    expect((await a.get("/api/documents")).body.documents[0].current.overviewStatus).toBe("failed");
  });
});
