import { toAsciiDigits } from "./digits.js";

/** Stable form for page/chunk hashing: NFKC, ASCII digits, single spaces, trimmed. */
export function normalizeForHash(s: string): string {
  return toAsciiDigits(s.normalize("NFKC")).replace(/\s+/g, " ").trim();
}

/** Form for quote matching: hash form plus straight quotes, "-" dashes, no table pipes, lowercase. */
export function normalizeForMatch(s: string): string {
  const folded = toAsciiDigits(s.normalize("NFKC"))
    .replace(/[‘’‚‛]/g, "'")
    .replace(/[“”„‟]/g, '"')
    .replace(/[‐-―−]/g, "-")
    .replace(/\|/g, "");
  return folded.replace(/\s+/g, " ").trim().toLowerCase();
}
