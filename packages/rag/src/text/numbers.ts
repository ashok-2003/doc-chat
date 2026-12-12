import { toAsciiDigits } from "./digits.js";

const UNIT = "(?:lakhs?|lacs?|crores?|millions?|billions?|लाख|करो(?:ड़?|ड़))";
/** Block only digit-dot-digit continuations, so "Rs.5000" and "No.5" keep their number. */
export const NUMBER_WITH_UNIT = new RegExp(
  `(?<!\\d)(?<!\\d\\.)(\\d+(?:,\\d+)*(?:\\.\\d+)*)(?:\\s*(${UNIT})(?![\\p{L}\\p{M}]))?`,
  "giu",
);

function scale(raw: string, exp: number): string {
  const [int = "0", frac = ""] = raw.split(".");
  const padded = frac.padEnd(exp, "0");
  const whole = (int + padded.slice(0, exp)).replace(/^0+(?=\d)/, "");
  const rest = padded.slice(exp).replace(/0+$/, "");
  return rest ? `${whole}.${rest}` : whole;
}

/**
 * Canonical numbers in text: grouping commas removed (Western and Indian), currency
 * symbols and a trailing % dropped, Devanagari digits mapped. Decimals and dotted dates
 * keep their written form. "5 lakh" / "2.5 crore" become exact integers (500000, 25000000).
 * Digits inside word-like IDs (INV-2024-0042) are also returned.
 */
export function extractNumbers(s: string): string[] {
  const out: string[] = [];
  for (const m of toAsciiDigits(s).matchAll(NUMBER_WITH_UNIT)) {
    const raw = (m[1] ?? "").replace(/,/g, "");
    const unit = m[2]?.toLowerCase();
    if (!unit) out.push(raw);
    else out.push(scale(raw, /billion/.test(unit) ? 9 : /million/.test(unit) ? 6 : /crore|करो/.test(unit) ? 7 : 5));
  }
  return out;
}
