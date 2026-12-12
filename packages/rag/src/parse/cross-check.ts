import { extractNumbers } from "../text/numbers.js";

/** A text layer shorter than this is too thin to vouch for the reader's numbers: callers skip the check below it. */
export const CROSS_CHECK_MIN_CHARS = 20;

/**
 * A misread number (4,800 read as 4,500) must never become an answer: every number the AI reader wrote has to appear in
 * the page's text layer; `missing` lists the numbers it lacks. The caller decides whether the layer is worth checking
 * against (CROSS_CHECK_MIN_CHARS).
 */
export function crossCheckNumbers(aiMarkdown: string, textLayer: string): { ok: boolean; missing: string[] } {
  const known = new Set(extractNumbers(textLayer));
  const missing = [...new Set(extractNumbers(aiMarkdown.replace(/<[^>]*>/g, " ")))].filter((n) => !known.has(n));
  return { ok: missing.length === 0, missing };
}

/** Cells in a row, a colspan counting for the columns it spans. */
const cells = (row: string): number =>
  [...row.matchAll(/<t[dh]([\s>][^>]*)?>/gi)].reduce(
    (n, c) => n + Number(/colspan\s*=\s*["']?(\d+)/i.exec(c[1] ?? "")?.[1] ?? 1),
    0,
  );

/** True when every row of every HTML table in the Markdown has as many cells as the table's first row (no unclosed tables). */
export function tableShapeOk(md: string): boolean {
  const opens = (md.match(/<table[\s>]/gi) ?? []).length;
  const closes = (md.match(/<\/table>/gi) ?? []).length;
  if (opens !== closes) return false;
  for (const table of md.matchAll(/<table[\s>][\s\S]*?<\/table>/gi)) {
    const rows = [...table[0].matchAll(/<tr[\s>][\s\S]*?<\/tr>/gi)].map((r) => cells(r[0]));
    if (rows.length === 0 || rows.some((n) => n !== rows[0] || n === 0)) return false;
  }
  return true;
}
