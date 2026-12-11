import { type Block, type Extracted, collapseWs } from "./blocks.js";

/**
 * Layout-aware PDF text extraction.
 *
 * Plain pdf text extraction flattens tables into an unreadable word soup
 * ("Q1 Q2 Revenue 120 340 Costs 80 95"), and then retrieval and the model
 * both misread which number belongs to which row and column. Here we rebuild
 * lines from glyph positions, split lines into cells wherever there is a wide
 * horizontal gap, and treat runs of multi-cell lines as tables. That keeps
 * row and column structure, which matters most for the questions users ask.
 */

interface Item {
  str: string;
  x: number;
  y: number;
  w: number;
  h: number;
}
interface Line {
  y: number;
  h: number;
  cells: string[];
  /** In the top or bottom 8% of the page: where running headers/footers live. */
  edge: boolean;
}

// pdfjs is ESM-only and heavy; load it lazily once.
let pdfjsP: Promise<typeof import("pdfjs-dist/legacy/build/pdf.mjs")> | undefined;
const pdfjs = () => (pdfjsP ??= import("pdfjs-dist/legacy/build/pdf.mjs"));

export async function extractPdf(data: Uint8Array): Promise<Extracted> {
  const lib = await pdfjs();
  // pdf.js v6 no longer evaluates font code (the old isEvalSupported switch is gone); we also
  // skip system fonts, and only ever read text content (nothing renders, no scripts run).
  const task = lib.getDocument({ data, useSystemFonts: false, stopAtErrors: false, verbosity: 0 });
  const doc = await task.promise;

  const pages: Line[][] = [];
  try {
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const content = await page.getTextContent();
      const items: Item[] = [];
      for (const it of content.items) {
        if (!("str" in it) || !it.str.trim()) continue;
        // transform = [a, b, c, d, e, f]: e/f are the glyph origin, d the vertical scale.
        const [, , , d = 0, e = 0, f = 0] = it.transform as number[];
        items.push({ str: it.str, x: e, y: f, w: it.width, h: Math.abs(it.height || d) || 10 });
      }
      const [, y0 = 0, , y1 = 792] = page.view;
      pages.push(buildLines(items, y0, y1));
      page.cleanup();
    }
  } finally {
    await task.destroy();
  }

  const warnings: string[] = [];
  const empty = pages.flatMap((lines, i) => (lines.length === 0 ? [i + 1] : []));
  if (empty.length === pages.length && pages.length > 0) {
    warnings.push(
      "This PDF has no text layer (it looks scanned), so nothing in it can be searched. Upload a text-based PDF or an OCR'd copy.",
    );
  } else if (empty.length > 0) {
    warnings.push(
      `${empty.length} page(s) have no extractable text and can't be searched (likely scanned images): ${summarizePages(empty)}.`,
    );
  }

  const boilerplate = findRepeatedHeadersFooters(pages);
  const bodyHeight = medianLineHeight(pages);
  const blocks: Block[] = [];
  pages.forEach((lines, i) => {
    const kept = lines.filter((l) => !(l.edge && boilerplate.has(lineKey(l))));
    blocks.push(...linesToBlocks(kept, i + 1, bodyHeight));
  });
  return { blocks, pageCount: pages.length, warnings };
}

function buildLines(items: Item[], pageBottom: number, pageTop: number): Line[] {
  const band = (pageTop - pageBottom) * 0.08;
  // Top-to-bottom (PDF y grows upward), then left-to-right.
  items.sort((a, b) => b.y - a.y || a.x - b.x);
  const rows: [Item, ...Item[]][] = []; // each row has at least the item that opened it
  for (const it of items) {
    const row = rows[rows.length - 1];
    if (row && Math.abs(row[0].y - it.y) <= Math.max(2, Math.min(row[0].h, it.h) * 0.5)) row.push(it);
    else rows.push([it]);
  }
  return rows.map((row) => {
    row.sort((a, b) => a.x - b.x);
    const cells: string[] = [];
    let cur = "";
    let prev: Item | undefined;
    for (const it of row) {
      if (prev) {
        const gap = it.x - (prev.x + prev.w);
        const charW = Math.max(1, prev.w / Math.max(1, prev.str.length));
        if (gap > Math.max(3 * charW, prev.h * 1.2)) {
          cells.push(collapseWs(cur));
          cur = "";
        } else if (gap > charW * 0.2 && !cur.endsWith(" ") && !it.str.startsWith(" ")) {
          cur += " ";
        }
      }
      cur += it.str;
      prev = it;
    }
    cells.push(collapseWs(cur));
    const y = row[0].y;
    return {
      y,
      h: Math.max(...row.map((r) => r.h)),
      cells: cells.filter(Boolean),
      edge: y > pageTop - band || y < pageBottom + band,
    };
  });
}

function linesToBlocks(lines: Line[], page: number, bodyHeight: number): Block[] {
  const blocks: Block[] = [];
  let para: string[] = [];
  let table: string[][] = [];
  let prevY: number | undefined;
  let prevH = bodyHeight;

  const flushPara = () => {
    if (para.length) blocks.push({ kind: "para", text: joinLines(para), page });
    para = [];
  };
  const flushTable = () => {
    if (table.length >= 2 && looksLikeTextColumns(table)) {
      // Two-column page layout, not a table: read the left column, then the right.
      blocks.push({ kind: "para", text: joinLines(table.map((r) => r[0] ?? "")), page });
      blocks.push({ kind: "para", text: joinLines(table.map((r) => r.slice(1).join(" "))), page });
    } else if (table.length >= 2) blocks.push({ kind: "table", rows: table, page });
    else if (table.length === 1 && table[0]) para.push(table[0].join("  "));
    table = [];
  };

  for (const line of lines) {
    const gap = prevY === undefined ? 0 : prevY - line.y;
    const bigGap = gap > Math.max(line.h, prevH) * 1.8;
    const text = line.cells.join(" ");
    const isHeading =
      line.cells.length === 1 && line.h >= bodyHeight * 1.2 && text.length <= 120 && /[A-Za-z]/.test(text);

    if (line.cells.length >= 2) {
      flushPara();
      table.push(line.cells);
    } else {
      flushTable();
      if (isHeading) {
        flushPara();
        blocks.push({ kind: "heading", text, level: line.h >= bodyHeight * 1.6 ? 1 : 2, page });
      } else {
        if (bigGap) flushPara();
        para.push(text);
      }
    }
    prevY = line.y;
    prevH = line.h;
  }
  flushTable();
  flushPara();
  return blocks;
}

/** Join wrapped lines, healing hyphenated line breaks ("docu-\nment" -> "document"). */
function joinLines(lines: string[]): string {
  let out = "";
  for (const l of lines) {
    if (!out) out = l;
    else if (/[a-z]-$/.test(out) && /^[a-z]/.test(l)) out = out.slice(0, -1) + l;
    else out += " " + l;
  }
  return collapseWs(out);
}

/** Table cells are short; columns of running prose are long and almost always exactly two. */
function looksLikeTextColumns(rows: string[][]): boolean {
  if (!rows.every((r) => r.length === 2)) return false;
  const lens = rows.flat().map((c) => c.length).sort((a, b) => a - b);
  return (lens[Math.floor(lens.length / 2)] ?? 0) > 35;
}

const lineKey = (l: Line) => l.cells.join(" ").replace(/\d+/g, "#").toLowerCase();

/**
 * Running headers/footers ("Page 3 of 40", "ACME Confidential") repeated on
 * most pages are noise for retrieval. Only lines physically in the top/bottom
 * band are candidates, and only those are removed, so body text that happens
 * to repeat (or a short page whose every line is "first or last") is kept.
 */
function findRepeatedHeadersFooters(pages: Line[][]): Set<string> {
  const out = new Set<string>();
  if (pages.length < 4) return out;
  const counts = new Map<string, number>();
  for (const lines of pages) {
    const edge = new Set(lines.filter((l) => l.edge).map(lineKey));
    for (const k of edge) counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  for (const [k, n] of counts) if (n >= pages.length * 0.6 && k.length < 120) out.add(k);
  return out;
}

function medianLineHeight(pages: Line[][]): number {
  const hs = pages.flat().map((l) => l.h).sort((a, b) => a - b);
  return hs[Math.floor(hs.length / 2)] ?? 10;
}

export function summarizePages(pages: number[]): string {
  // Collapse consecutive page numbers into [first, last] runs.
  const runs: [number, number][] = [];
  for (const p of pages) {
    const run = runs.at(-1);
    if (run && p === run[1] + 1) run[1] = p;
    else runs.push([p, p]);
  }
  const ranges = runs.map(([a, b]) => (a === b ? `${a}` : `${a}–${b}`));
  return ranges.length > 8 ? ranges.slice(0, 8).join(", ") + ", …" : ranges.join(", ");
}
