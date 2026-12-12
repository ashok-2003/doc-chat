import { RAG } from "@doc-chat/shared";
import { extractNumbers, normalizeForMatch } from "../text/index.js";
import type { Candidate, ContextUnit } from "../retrieve/types.js";
import type { RawClaim } from "./claim-stream.js";

export type VerifiedClaim = {
  text: string;
  citations: { unit: ContextUnit; chunk: Candidate; quote: string }[];
};

const isDigit = (c: string | undefined): boolean => c !== undefined && c >= "0" && c <= "9";

/** What may follow a number as part of it: a magnitude word, a percent sign, or a -/ joined digit group. */
const NUMBER_SUFFIX =
  /^(?:\s*(?:lakhs?|lacs?|crores?|लाख|करोड़|करोड|thousand|million|billion|mn|bn|k)(?![\p{L}\p{M}])|\s*%|[-/]\d)/iu;

/** True when the match [start, end) of `hay` begins or ends in the middle of a number. */
function cutsNumber(hay: string, start: number, end: number): boolean {
  const first = hay[start];
  const last = hay[end - 1];
  if (isDigit(first)) {
    const prev = hay[start - 1];
    if (isDigit(prev) || ((prev === "." || prev === ",") && isDigit(hay[start - 2]))) return true;
  }
  if (isDigit(last)) {
    const next = hay[end];
    if (isDigit(next) || ((next === "." || next === ",") && isDigit(hay[end + 1]))) return true;
    if (NUMBER_SUFFIX.test(hay.slice(end))) return true;
  }
  return false;
}

/** Normalized source span of the first occurrence that does not cut a number, or null. */
function findSpan(hay: string, needle: string): string | null {
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + 1)) {
    if (!cutsNumber(hay, i, i + needle.length)) return hay.slice(i, i + needle.length);
  }
  return null;
}

/**
 * The chunk of the unit that holds the quote, plus the matched span of the SOURCE text (so numbers
 * are read from the document, not from the model's quote). A quote spanning two adjacent chunks
 * goes to the first.
 */
function locate(unit: ContextUnit, normQuote: string): { chunk: Candidate; span: string } | null {
  const norm = unit.chunks.map((c) => normalizeForMatch(c.content));
  for (let i = 0; i < norm.length; i++) {
    const span = findSpan(norm[i] as string, normQuote);
    if (span !== null) return { chunk: unit.chunks[i] as Candidate, span };
  }
  for (let i = 0; i + 1 < norm.length; i++) {
    const span = findSpan(`${norm[i]} ${norm[i + 1]}`, normQuote);
    if (span !== null) return { chunk: unit.chunks[i] as Candidate, span };
  }
  return null;
}

export function verifyClaim(claim: RawClaim, units: ContextUnit[]): VerifiedClaim | null {
  const citations: VerifiedClaim["citations"] = [];
  const quoted = new Set<string>();
  for (const cit of claim.citations) {
    const unit = units.find((u) => u.ref === cit.source);
    if (!unit) continue;
    const normQuote = normalizeForMatch(cit.quote);
    if (normQuote.length < RAG.minQuoteChars) continue;
    const hit = locate(unit, normQuote);
    if (!hit) continue;
    citations.push({ unit, chunk: hit.chunk, quote: cit.quote });
    for (const n of extractNumbers(hit.span)) quoted.add(n);
  }
  if (citations.length === 0) return null;
  if (!extractNumbers(claim.text).every((n) => quoted.has(n))) return null;
  return { text: claim.text, citations };
}
