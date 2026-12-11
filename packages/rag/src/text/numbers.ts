import { toAsciiDigits } from "./digits.js";

const NUMBER = /(?<![\d.])\d+(?:,\d+)*(?:\.\d+)*/g;

/**
 * Canonical numbers in text: grouping commas removed (Western and Indian), currency
 * symbols and a trailing % dropped, Devanagari digits mapped. Decimals and dotted dates
 * keep their written form. Digits inside word-like IDs (INV-2024-0042) are also returned.
 */
export function extractNumbers(s: string): string[] {
  const out: string[] = [];
  for (const m of toAsciiDigits(s).matchAll(NUMBER)) {
    const raw = m[0];
    // "1, 2" style lists never match because grouping commas have no space after them.
    out.push(raw.replace(/,/g, ""));
  }
  return out;
}
