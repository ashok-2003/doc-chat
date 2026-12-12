import { openPdf, type TextLayerPage } from "./pdf.js";

export type PageRoute = { pageNo: number; hard: boolean; reasons: string[] };

/** The part of LiteParse's page-complexity verdict the router reads. */
export type PageComplexity = {
  pageNumber: number;
  needsOcr: boolean;
  reasons: string[];
  layout?: { reasons: string[] };
};
export type ComplexityChecker = { isComplex(bytes: Uint8Array): Promise<PageComplexity[]> };
export type RouteOptions = {
  /** Loads the layout checker; LiteParse by default. A loader that throws (native binding missing) selects the heuristic fallback. */
  loadChecker?: () => Promise<ComplexityChecker>;
};

/** Fewer characters than this is a page without a usable text layer. */
export const MIN_PAGE_CHARS = 50;
const SCAN_MAX_CHARS = 200;
const SCAN_IMAGE_COVERAGE = 0.5;
const BAD_CHAR_SHARE = 0.05;
const BAD_CHARS = /[\p{Cc}\p{Co}\p{Cn}\p{Cs}�]/gu;
const DEVANAGARI = /[ऀ-ॿ]/u;
// LiteParse flags little or no text; the text rules below decide that (short pages are normal, empty ones need no reader).
const TEXT_AMOUNT = new Set(["sparse-text", "no-text"]);
const MIN_LINES = 3;
const MIN_COLUMN_GAP = 2; // x the line height of empty space between two text runs that makes them separate columns
const X_BIN = 6; // pt: run starts this close share a column

const defaultChecker: () => Promise<ComplexityChecker> = async () => {
  const { LiteParse } = await import("@llamaindex/liteparse");
  const parser = new LiteParse({ ocrEnabled: false, quiet: true });
  return { isComplex: (bytes) => parser.isComplex(new Uint8Array(bytes)) };
};

/**
 * Which pages need the AI page reader: scanned, garbled, tables, several columns, Devanagari, or invisible text.
 * LiteParse (layout analysis, no OCR) gives the layout verdict; when its native binding cannot load or run, a heuristic
 * over the pdf.js text positions stands in. The text-only rules (no text, garbled, scanned) always apply.
 */
export async function routePages(
  bytes: Uint8Array,
  pages: TextLayerPage[],
  opts: RouteOptions = {},
): Promise<PageRoute[]> {
  let layout: Map<number, string[]>;
  try {
    const checker = await (opts.loadChecker ?? defaultChecker)();
    layout = new Map(
      (await checker.isComplex(bytes)).map((p) => [
        p.pageNumber,
        [...(p.needsOcr ? p.reasons : []), ...(p.layout?.reasons ?? [])].filter((r) => !TEXT_AMOUNT.has(r)),
      ]),
    );
  } catch {
    layout = await heuristicLayout(bytes, pages);
  }
  return pages.map((p) => {
    const reasons = [...new Set([...textReasons(p), ...(layout.get(p.pageNo) ?? [])])];
    return { pageNo: p.pageNo, hard: reasons.length > 0, reasons };
  });
}

function textReasons(p: TextLayerPage): string[] {
  const reasons: string[] = [];
  // a page with no text and no image is blank: nothing to read
  if (p.charCount < MIN_PAGE_CHARS && (p.charCount > 0 || p.imageCoverage > 0)) reasons.push("no-text");
  if (
    p.charCount > 0 &&
    ((p.text.match(BAD_CHARS)?.length ?? 0) + p.text.split("(cid:").length - 1) / p.charCount > BAD_CHAR_SHARE
  )
    reasons.push("garbled");
  if (p.imageCoverage > SCAN_IMAGE_COVERAGE && p.charCount < SCAN_MAX_CHARS) reasons.push("scanned");
  if (DEVANAGARI.test(p.text)) reasons.push("devanagari");
  if (p.hasInvisibleText) reasons.push("invisible-text");
  return reasons;
}

type Run = { x: number; end: number; y: number; h: number };

/** Layout rules from text positions: lines whose runs start at the same x again and again are columns or table cells. */
async function heuristicLayout(bytes: Uint8Array, pages: TextLayerPage[]): Promise<Map<number, string[]>> {
  const out = new Map<number, string[]>();
  const pdf = await openPdf(bytes);
  try {
    for (const { pageNo } of pages) {
      const page = await pdf.getPage(pageNo);
      try {
        const { items } = await page.getTextContent();
        const runs: Run[] = items.flatMap((it) =>
          "str" in it && it.str.trim() && it.height > 0
            ? [{ x: it.transform[4]!, end: it.transform[4]! + it.width, y: it.transform[5]!, h: it.height }]
            : [],
        );
        out.set(pageNo, columnReasons(runs));
      } finally {
        page.cleanup();
      }
    }
  } finally {
    await pdf.loadingTask.destroy();
  }
  return out;
}

function columnReasons(runs: Run[]): string[] {
  const rows: Run[][] = [];
  for (const r of [...runs].sort((a, b) => b.y - a.y || a.x - b.x)) {
    const row = rows.at(-1);
    if (row && Math.abs(row[0]!.y - r.y) <= 0.5 * Math.max(row[0]!.h, r.h)) row.push(r);
    else rows.push([r]);
  }
  // starts of the runs that follow a wide gap, per row: the cells/columns after the first
  const starts = rows
    .map((row) => row.sort((a, b) => a.x - b.x))
    .map(
      (row) =>
        new Set(
          row.flatMap((r, i) =>
            i === 0 ? [0] : r.x - row[i - 1]!.end > MIN_COLUMN_GAP * r.h ? [Math.round(r.x / X_BIN)] : [],
          ),
        ),
    )
    .filter((s) => s.size >= 2);
  const counts = new Map<number, number>();
  for (const s of starts) for (const x of s) counts.set(x, (counts.get(x) ?? 0) + 1);
  const columns = [...counts.values()].filter((n) => n >= MIN_LINES).length; // x positions repeated on 3+ lines
  if (columns >= 3) return ["table-likely"];
  if (columns >= 2) return ["multi-column"];
  return [];
}
