/**
 * `npm run eval`: end-to-end answer-quality evaluation against the real
 * model provider. Not part of `npm test` (it costs money and is not
 * deterministic). Writes docs/eval.md.
 *
 *   npm run eval                  # real Gemini, writes docs/eval.md
 *   AI_PROVIDER=fake npm run eval # harness smoke test only; writes nothing
 *   npm run eval -- --delay=4000  # pause between questions (free-tier rate limits)
 *
 * A run where any question errored (quota, outage) is INVALID: it reports
 * the errors and exits non-zero without touching docs/eval.md, because an
 * error is not a wrong answer and must not be published as one.
 *
 * Metrics
 *   retrieval recall@k   the evidence passage was among the passages retrieved for the
 *                        exact query the chat searched with (follow-ups: the rewritten query)
 *   answer accuracy      answerable case: all expected facts present, no forbidden ones, not refused
 *   refusal accuracy     unanswerable case: status is not_found
 *   false refusals       answerable case answered "not found"
 *   citation verified    share of citations whose quote was found in its source
 *   citation supported   of verified citations the support check judged, share judged to back their sentence
 *   forbidden leaks      stale-version or injected content appeared in an answer
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PDFDocument, StandardFonts } from "pdf-lib";
import request from "supertest";
import { z } from "zod";
import { CSRF_HEADER, createApp, createContext } from "../app.js";
import { loadConfig } from "../config.js";
import { norm } from "../rag/answer.js";
import { retrieve } from "../rag/retrieve.js";
import { CASES, DOCS, type GoldenCase, type GoldenDoc } from "./golden.js";

const K = 12;
const DELAY_MS = Number(process.argv.find((a) => a.startsWith("--delay="))?.split("=")[1] ?? 0);

async function buildPdf(pages: Extract<GoldenDoc, { kind: "pdf" }>["pages"]) {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (const lines of pages) {
    const page = pdf.addPage([612, 792]);
    for (const [x, y, text, size] of lines) page.drawText(text, { x, y, size: size ?? 11, font });
  }
  return Buffer.from(await pdf.save());
}

// The API's response shapes, as far as the eval reads them.
const SignupRes = z.object({ user: z.object({ id: z.string() }) });
const UploadRes = z.object({ documentId: z.string() });
const DocumentsRes = z.object({
  documents: z.array(z.object({ title: z.string(), current: z.object({ status: z.string(), version: z.number() }).nullable() })),
});
const AskRes = z.object({
  conversationId: z.string(),
  assistantMessage: z.object({ status: z.string(), content: z.string(), citations: z.array(z.object({ verified: z.boolean(), supported: z.boolean().nullable() })) }),
});

interface Result {
  c: GoldenCase;
  status: string;
  answer: string;
  citations: { verified: boolean; supported: boolean | null }[];
  recall: boolean | null;
  correct: boolean;
  leaks: string[];
  missing: string[];
  ms: number;
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "doclens-eval-"));
  const cfg = loadConfig({ DATA_DIR: dir });
  const fake = cfg.AI_PROVIDER === "fake";
  const ctx = createContext(cfg);
  const app = createApp(ctx);
  const agent = request.agent(app);

  // Record the exact text the chat embeds for retrieval. For a follow-up that
  // is the model-rewritten standalone query, which no outside guess reproduces.
  // Only this eval's own context is wrapped; the app is unchanged.
  let searchedQuery: string | null = null;
  const embedQuery = ctx.ai.embedQuery.bind(ctx.ai);
  ctx.ai.embedQuery = (text: string) => {
    searchedQuery = text;
    return embedQuery(text);
  };
  // Read through a function: the assignment happens inside the callback, which
  // control-flow narrowing can't see, so a direct read would narrow to null.
  const lastSearchedQuery = (): string | null => searchedQuery;
  const post = (url: string) => agent.post(url).set(CSRF_HEADER, "1");

  console.log(`Eval: provider=${cfg.AI_PROVIDER} chat=${cfg.GEMINI_CHAT_MODEL} embed=${cfg.GEMINI_EMBED_MODEL}`);
  const signup = await post("/api/auth/signup").send({ email: "eval@example.test", password: "eval-password-123" }).expect(201);
  const userId = SignupRes.parse(signup.body).user.id;

  // Upload documents (in order, so v2 replaces v1).
  const docIdByName = new Map<string, string>();
  for (const d of DOCS) {
    const data = d.kind === "pdf" ? await buildPdf(d.pages) : Buffer.from(d.body);
    let req = post("/api/documents");
    if (d.replaces) {
      const target = docIdByName.get(d.replaces);
      if (!target) throw new Error(`${d.filename} replaces ${d.replaces}, which was not uploaded before it`);
      req = req.field("replaceDocumentId", target);
    }
    const res = await req.attach("file", data, d.filename);
    if (res.status !== 202) throw new Error(`Upload ${d.filename} failed: ${res.status} ${JSON.stringify(res.body)}`);
    docIdByName.set(d.filename, UploadRes.parse(res.body).documentId);
    await ctx.queue.idle();
  }
  const { documents: docs } = DocumentsRes.parse((await agent.get("/api/documents")).body);
  for (const d of docs) console.log(`  ${d.title}: ${d.current?.status ?? "not ready"} v${d.current?.version ?? "?"}`);

  const convByCase = new Map<string, string>();
  const results: Result[] = [];
  for (const c of CASES) {
    if (DELAY_MS && results.length) await new Promise((r) => setTimeout(r, DELAY_MS));
    const prev = c.followUpOf ? CASES.find((x) => x.id === c.followUpOf) : undefined;
    const started = Date.now();
    searchedQuery = null;
    const res = await post("/api/chat").send({ question: c.question, conversationId: prev ? convByCase.get(prev.id) : undefined });
    const ms = Date.now() - started;
    if (res.status !== 200) throw new Error(`Ask ${c.id} failed: ${res.status} ${JSON.stringify(res.body)}`);
    const { conversationId, assistantMessage: m } = AskRes.parse(res.body);
    convByCase.set(c.id, conversationId);

    // Recall: replay retrieval with the exact query the chat searched with
    // (same user, same index state), so follow-ups are measured as they ran.
    const query = lastSearchedQuery();
    let recall: boolean | null = null;
    const evidence = c.evidence ?? c.expect?.[0];
    if (!c.refusal && evidence) {
      if (query === null) throw new Error(`${c.id}: the chat answered without searching, so recall can't be measured`);
      const passages = await retrieve(ctx.db, ctx.ai, userId, query, { limit: K });
      recall = passages.some((p) => norm(p.text).includes(norm(evidence)));
    }

    const a = norm(m.content);
    const missing = (c.expect ?? []).filter((f) => !a.includes(norm(f)));
    const leaks = (c.forbid ?? []).filter((f) => a.includes(norm(f)));
    const correct = c.refusal
      ? m.status === "not_found" && leaks.length === 0
      : ["answered", "partial"].includes(m.status) && missing.length === 0 && leaks.length === 0;
    results.push({ c, status: m.status, answer: m.content, citations: m.citations, recall, correct, leaks, missing, ms });
    console.log(`  ${correct ? "PASS" : "FAIL"} ${c.id.padEnd(22)} ${m.status.padEnd(10)} ${ms}ms${missing.length ? ` missing=${missing.join("|")}` : ""}${leaks.length ? ` LEAK=${leaks.join("|")}` : ""}`);
  }

  await ctx.queue.close();
  const errored = results.filter((r) => r.status === "error");
  if (errored.length) {
    console.error(
      `\nRUN INVALID: ${errored.length}/${results.length} questions errored (${errored.map((r) => r.c.id).join(", ")}).` +
        `\nErrors are provider failures (e.g. quota 429), not wrong answers, so no scores are reported and docs/eval.md is unchanged.` +
        `\nRetry later or with --delay=4000.`,
    );
    process.exitCode = 1;
    return;
  }
  const report = render(results, cfg, fake);
  console.log(`\n${report.split("\n## Per question")[0] ?? ""}`);
  if (fake && !process.argv.includes("--write")) {
    console.log("\n(fake provider: harness smoke test only; docs/eval.md not written)");
    return;
  }
  const out = path.resolve(import.meta.dirname, "../../../../docs/eval.md");
  fs.writeFileSync(out, report);
  console.log(`\nWrote ${out}`);
}

function pct(n: number, d: number) {
  return d === 0 ? "n/a" : `${Math.round((100 * n) / d)}% (${n}/${d})`;
}

function render(rs: Result[], cfg: ReturnType<typeof loadConfig>, fake: boolean) {
  const answerable = rs.filter((r) => !r.c.refusal);
  const refusals = rs.filter((r) => r.c.refusal);
  const withRecall = answerable.filter((r) => r.recall !== null);
  const cites = rs.flatMap((r) => r.citations);
  const lat = rs.map((r) => r.ms).sort((a, b) => a - b);
  const q = (p: number) => lat[Math.min(lat.length - 1, Math.floor(p * lat.length))] ?? 0;
  const rows: [string, string][] = [
    [`Retrieval recall@${K}`, pct(withRecall.filter((r) => r.recall).length, withRecall.length)],
    ["Answer accuracy (answerable)", pct(answerable.filter((r) => r.correct).length, answerable.length)],
    ["Refusal accuracy (not in docs)", pct(refusals.filter((r) => r.correct).length, refusals.length)],
    ["False refusals", pct(answerable.filter((r) => r.status === "not_found").length, answerable.length)],
    ["Citations verified", pct(cites.filter((c) => c.verified).length, cites.length)],
    [
      "Verified citations backing their claim (support check)",
      pct(
        cites.filter((c) => c.verified && c.supported === true).length,
        cites.filter((c) => c.verified && c.supported !== null).length,
      ),
    ],
    ["Verified citations the support check couldn't judge", String(cites.filter((c) => c.verified && c.supported === null).length)],
    ["Answers shown as unverified", pct(rs.filter((r) => r.status === "unverified").length, rs.length)],
    ["Uncited statements flagged", String(rs.reduce((s, r) => s + (r.answer.match(/\[\?\]/g)?.length ?? 0), 0))],
    ["Forbidden content leaked (stale version / injection)", String(rs.reduce((s, r) => s + r.leaks.length, 0))],
    ["Latency p50 / p95", `${(q(0.5) / 1000).toFixed(1)}s / ${(q(0.95) / 1000).toFixed(1)}s`],
  ];
  const lines = [
    "# DocLens evaluation",
    "",
    fake ? "> **Fake provider: these numbers only prove the harness runs. They say nothing about quality.**\n" : "",
    `Run ${new Date().toISOString()} · chat \`${cfg.GEMINI_CHAT_MODEL}\` · rewrite \`${cfg.GEMINI_FAST_MODEL}\` · embeddings \`${cfg.GEMINI_EMBED_MODEL}\` (${cfg.EMBED_DIM}d)`,
    "",
    `Golden set: ${rs.length} questions over ${new Set(DOCS.map((d) => d.filename)).size} generated documents: a contract with numbered clauses and an embedded prompt injection, a tabular PDF report, and a travel policy uploaded as v1 then v2. Defined in \`apps/api/src/eval/golden.ts\`; re-run with \`npm run eval\`.`,
    "",
    "| Metric | Result |",
    "|---|---|",
    ...rows.map(([k, v]) => `| ${k} | ${v} |`),
    "",
    "## Per question",
    "",
    "| Case | Result | Status | Recall | Citations (verified) | Notes |",
    "|---|---|---|---|---|---|",
    ...rs.map(
      (r) =>
        `| ${r.c.id} | ${r.correct ? "✅" : "❌"} | ${r.status} | ${r.recall === null ? "-" : r.recall ? "yes" : "no"} | ${r.citations.length} (${r.citations.filter((c) => c.verified).length}) | ${[
          r.missing.length ? `missing: ${r.missing.join(", ")}` : "",
          r.leaks.length ? `LEAKED: ${r.leaks.join(", ")}` : "",
        ]
          .filter(Boolean)
          .join("; ")} |`,
    ),
    "",
  ];
  return lines.join("\n");
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
