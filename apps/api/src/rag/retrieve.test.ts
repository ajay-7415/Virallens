import { describe, expect, it } from "vitest";
import { makeTestApp, signedInAgent } from "../test/helpers.js";
import { configureVectorCache, retrieve, vectorCacheStats } from "./retrieve.js";

async function userWithDocs(h: ReturnType<typeof makeTestApp>, email: string, n: number) {
  const a = await signedInAgent(h.app, email);
  for (let i = 0; i < n; i++) {
    await a.post("/api/documents").attach("file", Buffer.from(`Doc ${i} for ${email}: ` + "lorem ipsum dolor ".repeat(400)), `d${i}.txt`);
  }
  await h.ctx.queue.idle();
  return (h.ctx.db.prepare(`SELECT id FROM users WHERE email = ?`).get(email) as { id: string }).id;
}

describe("vector cache", () => {
  it("stays within its byte budget by evicting least-recently-used users", async () => {
    const h = makeTestApp();
    const u1 = await userWithDocs(h, "one@example.com", 3);
    const u2 = await userWithDocs(h, "two@example.com", 3);
    const u3 = await userWithDocs(h, "three@example.com", 3);

    // Measure one user's footprint, then allow room for 1.5 of them.
    configureVectorCache(512);
    await retrieve(h.ctx.db, h.ai, u1, "lorem", { limit: 3 });
    const one = vectorCacheStats().bytes;
    expect(one).toBeGreaterThan(0);
    configureVectorCache((one * 1.5) / 1024 / 1024);
    for (const u of [u1, u2, u3]) await retrieve(h.ctx.db, h.ai, u, "lorem", { limit: 3 });
    const s = vectorCacheStats();
    expect(s.bytes).toBeLessThanOrEqual(s.budgetBytes);
    expect(s.users).toBe(1); // only the most recent user fits

    // Results are identical whether or not a user's vectors were cached.
    configureVectorCache(0);
    const uncached = await retrieve(h.ctx.db, h.ai, u1, "Doc 1 lorem", { limit: 3 });
    configureVectorCache(512);
    const cached = await retrieve(h.ctx.db, h.ai, u1, "Doc 1 lorem", { limit: 3 });
    expect(cached.map((r) => r.id)).toEqual(uncached.map((r) => r.id));
    expect(vectorCacheStats().users).toBeGreaterThanOrEqual(1);
  });
});
