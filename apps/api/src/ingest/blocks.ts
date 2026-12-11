/** The structured intermediate form every extractor produces and the chunker consumes. */
export type Block =
  | { kind: "heading"; text: string; level: number; page: number | null }
  | { kind: "para"; text: string; page: number | null }
  | { kind: "table"; rows: string[][]; page: number | null };

export interface Extracted {
  blocks: Block[];
  pageCount: number | null;
  warnings: string[];
}

export function tableToText(rows: string[][]): string {
  return rows.map((r) => `| ${r.map((c) => c.replace(/\|/g, "/").trim()).join(" | ")} |`).join("\n");
}

export const collapseWs = (s: string) => s.replace(/[ \t\u00a0]+/g, " ").trim();
