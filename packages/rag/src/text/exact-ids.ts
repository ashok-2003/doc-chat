import { toAsciiDigits } from "./digits.js";

const D = "[0-9०-९]";
const ID_PATTERNS: RegExp[] = [
  // currency amounts, Western or Indian grouping, optional decimals
  new RegExp(`(?:₹|\\bRs\\.?|\\bINR|\\$)\\s?${D}+(?:,${D}+)*(?:\\.${D}+)?`, "giu"),
  // alphanumeric reference IDs with hyphenated digit groups: INV-2024-0042, PO-17
  new RegExp(`\\b[A-Z]{2,}(?:-[A-Z0-9]+)*-${D}+(?:-[A-Z0-9]+)*\\b`, "gu"),
  // dotted dates and clause numbers: 31.03.2026, 14.2, 3.1.4
  new RegExp(`(?<![\\w.])${D}+(?:\\.${D}+)+(?![\\w])`, "gu"),
  // slash or dash dates: 31/03/2026, 2026-03-31
  new RegExp(`(?<![\\w])${D}{1,4}[/-]${D}{1,2}[/-]${D}{1,4}(?![\\w])`, "gu"),
];

/** Strings in the question that need exact-match lookup (clauses, IDs, amounts, dates). */
export function extractExactIds(q: string): string[] {
  const found: { index: number; text: string }[] = [];
  for (const p of ID_PATTERNS) {
    for (const m of q.matchAll(p)) found.push({ index: m.index, text: toAsciiDigits(m[0]).trim() });
  }
  found.sort((a, b) => a.index - b.index);
  return [...new Set(found.map((f) => f.text))];
}
