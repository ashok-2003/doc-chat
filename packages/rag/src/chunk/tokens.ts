import { countTokens as encodeCount } from "gpt-tokenizer/encoding/o200k_base";

/** Estimate of model tokens (o200k_base). */
export function countTokens(s: string): number {
  // special-token look-alikes in a document ("<|endoftext|>") are plain text, not an error
  return s.length === 0 ? 0 : encodeCount(s, { disallowedSpecial: new Set() });
}

/** Text longer than this many characters per allowed token is assumed not to fit, without tokenizing it. */
const CHARS_PER_TOKEN_CEILING = 16;

export function fits(text: string, maxTokens: number): boolean {
  if (text.length > maxTokens * CHARS_PER_TOKEN_CEILING) return false;
  return countTokens(text) <= maxTokens;
}

const SENTENCE_BOUNDARY = /(?<=[.?!।])\s+/u;

export function splitSentences(text: string): string[] {
  return text.split(SENTENCE_BOUNDARY).filter((s) => s.length > 0);
}

function splitWords(text: string): string[] {
  return text.split(/\s+/u).filter((s) => s.length > 0);
}

function sliceByChars(text: string, maxTokens: number): string[] {
  const out: string[] = [];
  let pos = 0;
  const window = maxTokens * 3;
  while (pos < text.length) {
    let end = Math.min(text.length, pos + window);
    for (;;) {
      // never cut a surrogate pair in half
      let e = end;
      if (e < text.length) {
        const c = text.charCodeAt(e - 1);
        if (c >= 0xd800 && c <= 0xdbff) e -= 1;
      }
      if (e <= pos) e = Math.min(text.length, pos + 1);
      const piece = text.slice(pos, e);
      if (countTokens(piece) <= maxTokens || piece.length <= 1) {
        out.push(piece);
        pos = e;
        break;
      }
      end = pos + Math.max(1, Math.floor(piece.length / 2));
    }
  }
  return out;
}

/**
 * Splits text into pieces of at most maxTokens: sentence boundaries first, then whitespace, then
 * fixed-size character slices. Pieces are packed greedily and joined with a single space.
 */
export function hardSplit(text: string, maxTokens: number): string[] {
  const out: string[] = [];
  let cur = "";
  const flush = (): void => {
    if (cur) out.push(cur);
    cur = "";
  };
  const push = (atom: string): void => {
    const candidate = cur ? `${cur} ${atom}` : atom;
    if (fits(candidate, maxTokens)) {
      cur = candidate;
      return;
    }
    flush();
    cur = atom;
  };
  for (const sentence of splitSentences(text)) {
    if (fits(sentence, maxTokens)) {
      push(sentence);
      continue;
    }
    for (const word of splitWords(sentence)) {
      if (fits(word, maxTokens)) {
        push(word);
        continue;
      }
      flush();
      out.push(...sliceByChars(word, maxTokens));
    }
  }
  flush();
  return out;
}
