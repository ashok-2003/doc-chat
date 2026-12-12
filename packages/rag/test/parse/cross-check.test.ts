import { describe, expect, it } from "vitest";
import {
  CROSS_CHECK_MIN_CHARS,
  READER_HINT_MAX_CHARS,
  READER_PROMPT,
  readerHint,
  readerOutputSuspect,
  crossCheckNumbers,
  tableShapeOk,
} from "../../src/index.js";

const LAYER = "Invoice total for the quarter. Amount due: 4,800 rupees";

describe("crossCheckNumbers", () => {
  it("flags an AI-read number missing from the text layer", () => {
    const r = crossCheckNumbers("Total 4,500", "Total 4,800");
    expect(r.ok).toBe(false);
    expect(r.missing).toEqual(["4500"]);
  });
  it("accepts Indian grouping and Devanagari digits as the same number", () => {
    expect(crossCheckNumbers("₹1,50,000", "१५०००० रुपये").ok).toBe(true);
    expect(crossCheckNumbers("₹1,50,000 rupees due", "Rupees due: 150000 for the quarter").ok).toBe(true);
  });
  it("accepts matching numbers and ignores numbers inside HTML tags", () => {
    expect(crossCheckNumbers(`<table><tr><td colspan="2">Due 4,800</td></tr></table>`, LAYER).ok).toBe(true);
  });
  it("does not let a comparison sign swallow a number", () => {
    const r = crossCheckNumbers("a < 4,500 b > c", "total 4,800 and some more text");
    expect(r).toEqual({ ok: false, missing: ["4500"] });
  });
  it("exports the shortest text layer worth checking against", () => {
    expect(CROSS_CHECK_MIN_CHARS).toBe(20);
  });
});

describe("tableShapeOk", () => {
  const table = (...rows: string[]) => `<table>${rows.map((r) => `<tr>${r}</tr>`).join("")}</table>`;
  it("accepts rows with the header's cell count", () => {
    expect(tableShapeOk(table("<th>A</th><th>B</th>", "<td>1</td><td>2</td>"))).toBe(true);
    expect(tableShapeOk("Just text.")).toBe(true);
  });
  it("counts a colspan as the columns it spans", () => {
    expect(tableShapeOk(table("<th>A</th><th>B</th><th>C</th>", `<td colspan="2">1</td><td>2</td>`))).toBe(true);
  });
  it("rejects a short row or an unclosed table", () => {
    expect(tableShapeOk(table("<th>A</th><th>B</th>", "<td>1</td>"))).toBe(false);
    expect(tableShapeOk("<table><tr><th>A</th></tr>")).toBe(false);
  });
});

describe("READER_PROMPT", () => {
  it("keeps the reading rules and calls the text layer untrusted", () => {
    for (const rule of ["reading order", "HTML <table>", "<th>", "[illegible]", "not visible", "Output only"])
      expect(READER_PROMPT).toContain(rule);
    expect(READER_PROMPT).toMatch(/untrusted/);
    expect(READER_PROMPT).toContain("<<TEXT_LAYER>>");
  });
});

describe("readerOutputSuspect", () => {
  const layer = "Price schedule. Steel bolts 1,200 4,500. Copper wire 350 18,250. Total 3,625";
  it("flags empty, [illegible]-only and far shorter output", () => {
    expect(readerOutputSuspect("", layer)).toBe(true);
    expect(readerOutputSuspect(" \n ", layer)).toBe(true);
    expect(readerOutputSuspect(" [illegible] ", layer)).toBe(true);
    expect(readerOutputSuspect("Price", layer)).toBe(true);
  });
  it("accepts a full transcription, including one with HTML tables", () => {
    expect(readerOutputSuspect(layer, layer)).toBe(false);
    expect(readerOutputSuspect(`<table><tr><td>${layer}</td></tr></table>`, layer)).toBe(false);
  });
});

describe("readerHint", () => {
  it("caps the text layer handed to the reader", () => {
    expect(readerHint("x".repeat(READER_HINT_MAX_CHARS + 500))).toHaveLength(READER_HINT_MAX_CHARS);
    expect(readerHint("short")).toBe("short");
  });
});
