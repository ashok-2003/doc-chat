/** Quote matching for the source panel. Both sides are compared after NFKC, lower-casing, and dropping whitespace and punctuation. */

type Range = { start: number; end: number };

const DROP = /[\s\p{P}]/u;

function normalizeWithMap(text: string): { norm: string; map: number[] } {
  let norm = "";
  const map: number[] = [];
  let i = 0;
  for (const ch of text) {
    for (const c of ch.normalize("NFKC").toLowerCase()) {
      if (!DROP.test(c)) {
        norm += c;
        map.push(i);
      }
    }
    i += ch.length;
  }
  return { norm, map };
}

/** Range of `text` that matches `quote` (first occurrence), or null. */
export function findQuoteRange(text: string, quote: string): Range | null {
  const q = normalizeWithMap(quote).norm;
  if (!q) return null;
  const { norm, map } = normalizeWithMap(text);
  const at = norm.indexOf(q);
  if (at < 0) return null;
  const first = map[at];
  const last = map[at + q.length - 1];
  if (first === undefined || last === undefined) return null;
  // `last` points at the first UTF-16 unit of the last kept character; extend over a surrogate pair.
  const lastCodePoint = text.codePointAt(last) ?? 0;
  return { start: first, end: last + (lastCodePoint > 0xffff ? 2 : 1) };
}

/** [before, match, after] around the first case-insensitive occurrence of the quote, else a looser match, else null. */
export function splitByQuote(text: string, quote: string): [string, string, string] | null {
  const trimmed = quote.trim();
  if (!trimmed) return null;
  const at = text.toLowerCase().indexOf(trimmed.toLowerCase());
  const range =
    at >= 0 && text.toLowerCase().length === text.length
      ? { start: at, end: at + trimmed.length }
      : findQuoteRange(text, trimmed);
  if (!range) return null;
  return [text.slice(0, range.start), text.slice(range.start, range.end), text.slice(range.end)];
}

/** For a PDF page's text items: which part of each item belongs to the quote. Null when the quote is not on the page. */
export function matchItems(items: string[], quote: string): Map<number, Range> | null {
  const joined = items.join("");
  const range = findQuoteRange(joined, quote);
  if (!range) return null;
  const out = new Map<number, Range>();
  let offset = 0;
  items.forEach((item, index) => {
    const start = Math.max(range.start, offset);
    const end = Math.min(range.end, offset + item.length);
    if (start < end) out.set(index, { start: start - offset, end: end - offset });
    offset += item.length;
  });
  return out;
}

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** HTML for one PDF text item (react-pdf's customTextRenderer returns HTML): escaped, with the quote part in <mark>. */
export function highlightHtml(str: string, range: Range | undefined): string {
  if (!range) return escapeHtml(str);
  return `${escapeHtml(str.slice(0, range.start))}<mark>${escapeHtml(str.slice(range.start, range.end))}</mark>${escapeHtml(str.slice(range.end))}`;
}
