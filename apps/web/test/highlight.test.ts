import { describe, expect, it } from "vitest";
import { escapeHtml, findQuoteRange, highlightHtml, matchItems, splitByQuote } from "@/lib/highlight";

describe("highlight", () => {
  it("splits plain text at the first case-insensitive occurrence", () => {
    expect(splitByQuote("Pay the Fee. Pay the fee.", "pay the fee")).toEqual(["", "Pay the Fee", ". Pay the fee."]);
  });
  it("returns null when absent", () => {
    expect(splitByQuote("abc", "zzz")).toBeNull();
  });
  it("matches across whitespace and punctuation differences", () => {
    const text = "the   fee\nis “25,000” dollars";
    const r = findQuoteRange(text, 'The fee is "25,000"');
    expect(r && text.slice(r.start, r.end)).toBe("the   fee\nis “25,000");
  });
  it("maps a quote that spans several PDF text items onto those items", () => {
    const m = matchItems(
      ["Customer shall pay a termi", "nation fee of $25,000 within", "thirty days"],
      "a termination fee of $25,000",
    );
    expect(m?.get(0)).toEqual({ start: 19, end: 26 });
    expect(m?.get(1)).toEqual({ start: 0, end: 21 });
    expect(m?.has(2)).toBe(false);
  });
});

describe("escapeHtml and highlightHtml", () => {
  it("escapes < > & \" and '", () => {
    expect(escapeHtml(`<a href="x">Tom & 'Jerry'</a>`)).toBe(
      "&lt;a href=&quot;x&quot;&gt;Tom &amp; &#39;Jerry&#39;&lt;/a&gt;",
    );
  });
  it("produces no tag from document text, with or without a highlight", () => {
    const str = "x <img src=x onerror=alert(1)> y";
    expect(highlightHtml(str, undefined)).not.toContain("<img");
    expect(highlightHtml(str, { start: 2, end: 10 })).not.toContain("<img");
    expect(highlightHtml(str, { start: 2, end: 10 })).toContain("<mark>&lt;img src</mark>");
  });
});
