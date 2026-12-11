import { toAsciiDigits } from "./digits.js";

const D = "[0-9०-९]";
const UNIT = "(?:lakhs?|lacs?|crores?|लाख|करो(?:ड\u093C?|\u095C))";
const ID_PATTERNS: RegExp[] = [
  // currency amounts, Western or Indian grouping, optional decimals, optional lakh/crore
  new RegExp(`(?:₹|\\bRs\\.?|\\bINR|\\$)\\s?${D}+(?:,${D}+)*(?:\\.${D}+)?(?:\\s?${UNIT}(?![\\p{L}\\p{M}]))?`, "giu"),
  // amount phrases without a currency symbol: 2.5 crore, ५ लाख
  new RegExp(`(?<![\\w.,])${D}+(?:\\.${D}+)?\\s?${UNIT}(?![\\p{L}\\p{M}])`, "giu"),
  // alphanumeric reference IDs with hyphenated digit groups: INV-2024-0042, PO-17
  new RegExp(`\\b[A-Z]{2,}(?:-[A-Z0-9]+)*-${D}+(?:-[A-Z0-9]+)*\\b`, "gu"),
  // dotted dates and clause numbers: 31.03.2026, 14.2, 3.1.4
  new RegExp(`(?<![\\w.])${D}+(?:\\.${D}+)+(?![\\w])`, "gu"),
  // slash or dash dates: 31/03/2026, 2026-03-31
  new RegExp(`(?<![\\w])${D}{1,4}[/-]${D}{1,2}[/-]${D}{1,4}(?![\\w])`, "gu"),
];

/** Strings in the question that need exact-match lookup (clauses, IDs, amounts, dates). */
export function extractExactIds(q: string): string[] {
  const found: { start: number; end: number; text: string }[] = [];
  for (const p of ID_PATTERNS) {
    for (const m of q.matchAll(p)) {
      found.push({ start: m.index, end: m.index + m[0].length, text: toAsciiDigits(m[0]).trim() });
    }
  }
  // drop matches contained in a longer one ("5" inside "₹5 lakh", "2.5" inside "2.5 crore")
  const kept = found.filter(
    (a) => !found.some((b) => b !== a && b.start <= a.start && a.end <= b.end && b.end - b.start > a.end - a.start),
  );
  kept.sort((a, b) => a.start - b.start);
  return [...new Set(kept.map((f) => f.text))];
}
