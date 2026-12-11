import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { makePdf, makeTestApp, signedInAgent } from "../test/helpers.js";
import { ExtractPool } from "./worker-pool.js";

describe("extraction worker pool", () => {
  it("keeps the API responsive while a large PDF is ingested", async () => {
    const h = makeTestApp();
    const a = await signedInAgent(h.app, "big@example.com");
    const pages = Array.from({ length: 120 }, (_, p) =>
      Array.from({ length: 40 }, (_, r) => [
        [50, 750 - r * 17, `Row ${p}-${r} item description text`],
        [300, 750 - r * 17, `${(p * 40 + r) * 3}.00`],
        [420, 750 - r * 17, `Category ${r % 9}`],
      ]).flat() as [number, number, string][],
    );
    const pdf = await makePdf(pages);

    // Measure event-loop stalls while the upload is processed.
    let maxLag = 0;
    let last = performance.now();
    const timer = setInterval(() => {
      const t = performance.now();
      maxLag = Math.max(maxLag, t - last - 5);
      last = t;
    }, 5);
    const res = await a.post("/api/documents").attach("file", pdf, "ledger.pdf");
    expect(res.status).toBe(202);
    const health = await a.get("/api/health"); // answered while ingestion runs
    expect(health.status).toBe(200);
    await h.ctx.queue.idle();
    clearInterval(timer);

    const doc = (await a.get("/api/documents")).body.documents[0];
    expect(doc.current).toMatchObject({ status: "ready", pageCount: 120 });
    // Parsing 120 pages takes seconds of CPU; on the main thread this would stall for most of it.
    expect(maxLag).toBeLessThan(250);
    await h.ctx.queue.close();
  }, 60_000);

  it("kills a worker that exceeds the time limit and keeps serving", async () => {
    const pool = new ExtractPool(1, 1);
    const pdf = await makePdf([[[72, 700, "hello"]]]);
    await expect(pool.run("pdf", pdf)).rejects.toMatchObject({ name: "TimeoutError" });
    const slow = new ExtractPool(1, 30_000);
    const ok = await slow.run("text", Buffer.from("still works"));
    expect(ok.chunks[0]!.text).toBe("still works");
    await pool.close();
    await slow.close();
  });

  it("surfaces parser errors by name so users get the right message", async () => {
    const pool = new ExtractPool(1);
    await expect(pool.run("pdf", Buffer.from("%PDF-1.4 garbage"))).rejects.toMatchObject({ name: expect.stringMatching(/PDF|Exception/) });
    await pool.close();
  });
});

describe("system-scope job queries stay contained", () => {
  it("only the ingestion pipeline imports jobs-repo", () => {
    const root = path.resolve(import.meta.dirname, "..");
    const importers: string[] = [];
    const walk = (dir: string) => {
      for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, f.name);
        if (f.isDirectory()) walk(p);
        else if (p.endsWith(".ts") && !p.endsWith(".test.ts") && /jobs-repo\.js/.test(fs.readFileSync(p, "utf8"))) importers.push(path.relative(root, p).replace(/\\/g, "/"));
      }
    };
    walk(root);
    expect(importers).toEqual(["ingest/pipeline.ts"]);
  });
});
