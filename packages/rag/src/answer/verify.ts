import { RAG } from "@doc-chat/shared";
import { extractNumbers, normalizeForMatch } from "../text/index.js";
import type { Candidate, ContextUnit } from "../retrieve/types.js";
import type { RawClaim } from "./claim-stream.js";

export type VerifiedClaim = {
  text: string;
  citations: { unit: ContextUnit; chunk: Candidate; quote: string }[];
};

/** The chunk of the unit that holds the quote; a quote spanning two adjacent chunks goes to the first. */
function locate(unit: ContextUnit, normQuote: string): Candidate | null {
  const norm = unit.chunks.map((c) => normalizeForMatch(c.content));
  for (let i = 0; i < norm.length; i++) {
    if ((norm[i] as string).includes(normQuote)) return unit.chunks[i] as Candidate;
  }
  for (let i = 0; i + 1 < norm.length; i++) {
    if (`${norm[i]} ${norm[i + 1]}`.includes(normQuote)) return unit.chunks[i] as Candidate;
  }
  return null;
}

export function verifyClaim(claim: RawClaim, units: ContextUnit[]): VerifiedClaim | null {
  const citations: VerifiedClaim["citations"] = [];
  for (const cit of claim.citations) {
    const unit = units.find((u) => u.ref === cit.source);
    if (!unit) continue;
    const normQuote = normalizeForMatch(cit.quote);
    if (normQuote.length < RAG.minQuoteChars) continue;
    const chunk = locate(unit, normQuote);
    if (chunk) citations.push({ unit, chunk, quote: cit.quote });
  }
  if (citations.length === 0) return null;
  const quoted = new Set(citations.flatMap((c) => extractNumbers(c.quote)));
  if (!extractNumbers(claim.text).every((n) => quoted.has(n))) return null;
  return { text: claim.text, citations };
}
