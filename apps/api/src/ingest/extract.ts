import mammoth from "mammoth";
import { z } from "zod";
import { type Block, type Extracted, collapseWs } from "./blocks.js";
import { extractPdf } from "./pdf.js";

export const KindSchema = z.enum(["pdf", "docx", "text", "markdown", "csv"]);
export type Kind = z.infer<typeof KindSchema>;

export const ACCEPTED = ".pdf, .docx, .txt, .md, .csv";

/** Decide the format from magic bytes first, extension second; never trust the client's MIME type. */
export function detectKind(filename: string, buf: Buffer): Kind | null {
  const ext = filename.toLowerCase().split(".").pop() ?? "";
  if (buf.subarray(0, 5).toString("latin1") === "%PDF-") return "pdf";
  const isZip = buf[0] === 0x50 && buf[1] === 0x4b;
  if (isZip) return ext === "docx" ? "docx" : null;
  if (!looksLikeText(buf)) return null;
  if (ext === "md" || ext === "markdown") return "markdown";
  if (ext === "csv") return "csv";
  if (ext === "txt" || ext === "text") return "text";
  return null;
}

export const MIME: Record<Kind, string> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  text: "text/plain",
  markdown: "text/markdown",
  csv: "text/csv",
};

function looksLikeText(buf: Buffer): boolean {
  const sample = buf.subarray(0, 8192);
  return !sample.includes(0) && !/�{3,}/.test(sample.toString("utf8"));
}

export async function extract(kind: Kind, buf: Buffer): Promise<Extracted> {
  switch (kind) {
    case "pdf":
      return extractPdf(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
    case "docx":
      return extractDocx(buf);
    case "csv":
      return { blocks: [{ kind: "table", rows: parseCsv(buf.toString("utf8")), page: null }], pageCount: null, warnings: [] };
    case "markdown":
    case "text":
      return { blocks: textToBlocks(buf.toString("utf8").replace(/^\uFEFF/, "")), pageCount: null, warnings: [] };
  }
}

// ---------- DOCX ----------

async function extractDocx(buf: Buffer): Promise<Extracted> {
  // HTML (not raw text) so tables and headings survive.
  const { value: html } = await mammoth.convertToHtml({ buffer: buf });
  return { blocks: htmlToBlocks(html), pageCount: null, warnings: [] };
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", nbsp: " " };
const decode = (s: string) =>
  s.replace(/&(#x?[0-9a-f]+|\w+);/gi, (m, e: string) => {
    // Own keys only: `&constructor;` must not resolve to Object.prototype.constructor.
    const named = Object.hasOwn(ENTITIES, e) ? ENTITIES[e] : undefined;
    if (named !== undefined) return named;
    if (e.startsWith("#x")) return String.fromCodePoint(parseInt(e.slice(2), 16));
    if (e.startsWith("#")) return String.fromCodePoint(parseInt(e.slice(1), 10));
    return m;
  });
const stripTags = (s: string) => collapseWs(decode(s.replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, " ")));

export function htmlToBlocks(html: string): Block[] {
  const blocks: Block[] = [];
  const re = /<(h[1-6]|p|table|li)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  // Capture groups here are non-optional, so they always match; the "" defaults only satisfy the types.
  for (const [, tagName = "", inner = ""] of html.matchAll(re)) {
    const tag = tagName.toLowerCase();
    if (tag === "table") {
      const rows = [...inner.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].map(([, tr = ""]) =>
        [...tr.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(([, cell = ""]) => stripTags(cell)),
      );
      if (rows.length) blocks.push({ kind: "table", rows, page: null });
    } else {
      const text = stripTags(inner);
      if (!text) continue;
      if (tag.startsWith("h")) blocks.push({ kind: "heading", text, level: Number(tag[1]), page: null });
      else blocks.push({ kind: "para", text: tag === "li" ? `• ${text}` : text, page: null });
    }
  }
  return blocks;
}

// ---------- Plain text / Markdown ----------

export function textToBlocks(src: string): Block[] {
  const blocks: Block[] = [];
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  let para: string[] = [];
  let table: string[][] = [];
  const flushPara = () => {
    const text = collapseWs(para.join(" "));
    if (text) blocks.push({ kind: "para", text, page: null });
    para = [];
  };
  const flushTable = () => {
    if (table.length) blocks.push({ kind: "table", rows: table, page: null });
    table = [];
  };
  for (const raw of lines) {
    const line = raw.trimEnd();
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (/^\s*\|.*\|\s*$/.test(line)) {
      flushPara();
      if (!/^\s*\|?[\s:|-]+\|?\s*$/.test(line)) {
        table.push(line.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim()));
      }
      continue;
    }
    flushTable();
    if (h) {
      flushPara();
      const [, hashes = "", title = ""] = h;
      blocks.push({ kind: "heading", text: title.trim(), level: hashes.length, page: null });
    } else if (!line.trim()) {
      flushPara();
    } else {
      para.push(line);
    }
  }
  flushTable();
  flushPara();
  return blocks;
}

// ---------- CSV ----------

export function parseCsv(src: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const s = src.replace(/^\uFEFF/, "");
  for (let i = 0; i < s.length; i++) {
    const c = s.charAt(i);
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(cell.trim());
      cell = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && s[i + 1] === "\n") i++;
      row.push(cell.trim());
      if (row.some(Boolean)) rows.push(row);
      row = [];
      cell = "";
    } else cell += c;
  }
  row.push(cell.trim());
  if (row.some(Boolean)) rows.push(row);
  return rows;
}
