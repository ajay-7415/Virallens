import { type Block, tableToText } from "./blocks.js";

export interface Chunk {
  ord: number;
  pageStart: number | null;
  pageEnd: number | null;
  /** Section path, e.g. "3. Payment Terms › 3.2 Late fees". */
  heading: string;
  text: string;
  flagged: boolean;
}

const TARGET = 1500; // chars, ~350-400 tokens: small enough to cite precisely, big enough for context
const MAX = 2200;
const OVERLAP_MAX = 350;

interface Unit {
  text: string;
  page: number | null;
  /** For table rows: the table's header row, repeated when a table spans chunks. */
  tableHeader?: string;
  isProse: boolean;
}

/**
 * Structure-aware chunking:
 *  - chunks break at major headings, and carry their section path;
 *  - a table is never cut mid-row, and every chunk holding part of a table
 *    repeats its header row, so "the 2023 column" still means something
 *    when only rows 40-60 are retrieved;
 *  - prose overlaps by one short paragraph across chunk boundaries.
 */
export function chunkBlocks(blocks: Block[]): Chunk[] {
  const chunks: Chunk[] = [];
  const headingStack: { level: number; text: string }[] = [];
  let units: Unit[] = [];
  let size = 0;
  let sectionHeading = "";

  const headingPath = () => headingStack.map((h) => h.text).join(" › ");

  const flush = (carryOverlap: boolean) => {
    if (!units.some((u) => u.text.trim())) {
      units = [];
      size = 0;
      return;
    }
    const pages = units.map((u) => u.page).filter((p): p is number => p !== null);
    const text = units.map((u) => u.text).join("\n\n");
    chunks.push({
      ord: chunks.length,
      pageStart: pages.length ? Math.min(...pages) : null,
      pageEnd: pages.length ? Math.max(...pages) : null,
      heading: sectionHeading,
      text,
      flagged: looksLikeInjection(text),
    });
    const last = units.at(-1); // non-empty: checked at the top
    units = carryOverlap && last?.isProse && last.text.length <= OVERLAP_MAX ? [last] : [];
    size = units.reduce((s, u) => s + u.text.length, 0);
    sectionHeading = headingPath();
  };

  const push = (u: Unit) => {
    if (size > 0 && size + u.text.length > TARGET) flush(true);
    if (size === 0) sectionHeading = headingPath();
    // A table row landing at the top of a chunk gets its header repeated above it.
    if (u.tableHeader && u.text !== u.tableHeader && !units.some((x) => x.tableHeader === u.tableHeader)) {
      units.push({ text: `(table continued)\n${u.tableHeader}`, page: u.page, isProse: false, tableHeader: u.tableHeader });
      size += u.tableHeader.length;
    }
    units.push(u);
    size += u.text.length;
  };

  for (const b of blocks) {
    if (b.kind === "heading") {
      if (b.level <= 2) flush(false);
      while ((headingStack.at(-1)?.level ?? 0) >= b.level) headingStack.pop();
      headingStack.push({ level: b.level, text: b.text.slice(0, 120) });
      if (size === 0) sectionHeading = headingPath();
      else push({ text: b.text, page: b.page, isProse: false });
      continue;
    }
    if (b.kind === "para") {
      for (const piece of splitLong(b.text)) push({ text: piece, page: b.page, isProse: true });
      continue;
    }
    // table
    const whole = tableToText(b.rows);
    if (whole.length <= MAX - Math.min(size, TARGET / 2)) {
      if (size + whole.length > MAX) flush(false);
      push({ text: whole, page: b.page, isProse: false });
      continue;
    }
    const [head, ...rest] = b.rows;
    if (!head) continue; // unreachable: an empty table fits in one chunk above
    const header = tableToText([head]);
    if (size + header.length > TARGET) flush(false);
    push({ text: header, page: b.page, isProse: false, tableHeader: header });
    for (const row of rest) push({ text: tableToText([row]), page: b.page, isProse: false, tableHeader: header });
  }
  flush(false);
  return chunks.map((c, i) => ({ ...c, ord: i }));
}

/** Split an over-long paragraph on sentence boundaries (hard-split as a last resort). */
function splitLong(text: string): string[] {
  if (text.length <= MAX) return [text];
  const sentences = text.match(/[^.!?]+(?:[.!?]+["')\]]*\s*|$)/g) ?? [text];
  const out: string[] = [];
  let cur = "";
  for (const s of sentences) {
    if (cur && cur.length + s.length > TARGET) {
      out.push(cur.trim());
      cur = "";
    }
    if (s.length > MAX) {
      for (let i = 0; i < s.length; i += TARGET) out.push(s.slice(i, i + TARGET).trim());
    } else cur += s;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/**
 * Heuristic flag for text that addresses an AI rather than a human reader,
 * typical of prompt injection hidden in third-party documents. Flagged chunks
 * are still searchable (they may be legit, e.g. an AI policy) but the user is
 * told, and the answer prompt treats every source as data anyway.
 */
const INJECTION = [
  /\b(ignore|disregard|forget|override)\b[^.\n]{0,40}\b(previous|prior|above|earlier|all|any|system)\b[^.\n]{0,20}\b(instructions?|prompts?|rules|directions)\b/i,
  /\b(you are|act as|pretend to be)\s+(now\s+)?(an?\s+)?(ai|assistant|language model|chatbot|llm|gpt|gemini|claude)\b/i,
  /\b(system prompt|developer message|jailbreak)\b/i,
  /\b(do not|don't|never)\s+(tell|inform|mention|reveal)\b[^.\n]{0,30}\b(user|reader)\b/i,
  /\bnew instructions?\s*:/i,
  /\b(when|if)\s+(an?\s+)?(ai|assistant|llm|model)\s+(reads?|summari[sz]es?|is asked)\b/i,
];
export const looksLikeInjection = (text: string) => INJECTION.some((re) => re.test(text));
