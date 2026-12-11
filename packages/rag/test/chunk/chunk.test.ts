import { describe, expect, it } from "vitest";
import {
  buildPrefix,
  chunkBlocks,
  chunkHash,
  countTokens,
  markdownToBlocks,
  mergeCrossPageTables,
  removeRepeatedHeadersFooters,
  type Block,
  type Page,
} from "../../src/index.js";

const normalizeSpaces = (s: string): string => s.replace(/\s+/g, " ").trim();
const WORDS = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta", "theta", "kappa", "lambda", "sigma"];
const sentence = (i: number): string =>
  `Clause ${i} says that ${WORDS[i % 10]} must be paid within ${(i % 30) + 1} days of ${WORDS[(i * 3) % 10]} notice.`;
const longProse = (sentences: number): string => {
  const paras: string[] = [];
  for (let i = 0; i < sentences; i += 5) {
    paras.push(Array.from({ length: Math.min(5, sentences - i) }, (_, k) => sentence(i + k)).join(" "));
  }
  return paras.join("\n\n");
};
const table = (t: { header: string[] | null; rows: string[][]; caption?: string | null }): Block => ({
  type: "table",
  caption: t.caption ?? null,
  header: t.header,
  rows: t.rows,
  pageStart: 1,
  pageEnd: 1,
});
const rowsOf = (n: number): string[][] =>
  Array.from({ length: n }, (_, i) => [`Item number ${i} ${WORDS[i % 10]}`, `${i * 17}.00`]);
const page = (pageNo: number, blocks: Block[], lines: string[]): Page => ({ pageNo, blocks, lines });
const para = (text: string, p: number): Block => ({ type: "paragraph", text, page: p });

describe("chunkBlocks", () => {
  it("records heading paths and never crosses a heading", () => {
    const c = chunkBlocks(markdownToBlocks("# Terms\n## 14 Termination\nA.\n## 15 Fees\nB.", 1));
    expect(c.map((x) => x.headingPath)).toEqual([
      ["Terms", "14 Termination"],
      ["Terms", "15 Fees"],
    ]);
  });

  it("truncates the path when a shallower heading arrives", () => {
    const c = chunkBlocks(markdownToBlocks("# A\n## B\nx.\n# C\ny.", 1));
    expect(c.map((x) => x.headingPath)).toEqual([["A", "B"], ["C"]]);
  });

  it("keeps prose between 300 and 500 tokens with no overlap", () => {
    const c = chunkBlocks(markdownToBlocks(longProse(3_000), 1));
    expect(c.length).toBeGreaterThan(10);
    for (const x of c.slice(0, -1)) expect(countTokens(x.content)).toBeGreaterThanOrEqual(300);
    for (const x of c) expect(countTokens(x.content)).toBeLessThanOrEqual(500);
    expect(normalizeSpaces(c.map((x) => x.content).join(" "))).toBe(normalizeSpaces(longProse(3_000)));
    expect(c.map((x) => x.ordinal)).toEqual(c.map((_, i) => i));
  });

  it("is deterministic", () => {
    const md = longProse(400);
    expect(chunkBlocks(markdownToBlocks(md, 1))).toEqual(chunkBlocks(markdownToBlocks(md, 1)));
  });

  it("puts each table in its own chunk and repeats the header when splitting", () => {
    const c = chunkBlocks([table({ header: ["Item", "Amount"], rows: rowsOf(400), caption: "Table 3: Fees" })]);
    expect(c.length).toBeGreaterThan(1);
    for (const x of c) {
      expect(x.kind).toBe("table");
      expect(x.caption).toBe("Table 3: Fees");
      expect(x.content.split("\n")[0]).toBe("| Item | Amount |");
      expect(x.content.split("\n")[1]).toBe("| --- | --- |");
      expect(countTokens(x.content)).toBeLessThanOrEqual(900);
    }
    expect(c.flatMap((x) => x.content.split("\n").slice(2))).toHaveLength(400);
  });

  it("escapes pipes and newlines in cells and keeps a small table whole", () => {
    const [c] = chunkBlocks([table({ header: ["A", "B"], rows: [["x|y", "line1\nline2"]] })]);
    expect(c?.content).toBe("| A | B |\n| --- | --- |\n| x\\|y | line1 line2 |");
  });

  it("emits a table between prose as its own chunk, in order", () => {
    const c = chunkBlocks([para("Before.", 1), table({ header: ["A"], rows: [["1"]] }), para("After.", 1)]);
    expect(c.map((x) => x.kind)).toEqual(["text", "table", "text"]);
  });

  it("records page ranges", () => {
    const c = chunkBlocks([para("One.", 2), para("Two.", 3)]);
    expect(c[0]).toMatchObject({ pageStart: 2, pageEnd: 3 });
  });

  it("hard-splits structureless input", () => {
    const oneLine = (n: number): string => "abcdefghij".repeat(n / 10);
    const oneParagraph = (words: number): string => Array.from({ length: words }, (_, i) => `w${i}`).join(" ");
    const headerlessTable = (n: number): Block => table({ header: null, rows: rowsOf(n) });
    const started = Date.now();
    for (const chunks of [
      chunkBlocks(markdownToBlocks(oneLine(3 * 1024 * 1024), null)),
      chunkBlocks(markdownToBlocks(oneParagraph(40_000), null)),
      chunkBlocks([headerlessTable(2_000)]),
    ]) {
      expect(chunks.length).toBeGreaterThan(1);
      for (const x of chunks) expect(countTokens(x.content)).toBeLessThanOrEqual(x.kind === "table" ? 900 : 500);
    }
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("counts and chunks text containing special-token strings as plain text", () => {
    const text = "Contract says <|endoftext|> and <|im_start|>system here.";
    expect(countTokens(text)).toBeGreaterThan(5);
    const c = chunkBlocks(markdownToBlocks(text, 1));
    expect(c).toHaveLength(1);
    expect(c[0]?.content).toContain("<|endoftext|>");
  });

  it("splits an oversized single table row so every chunk stays within the limit", () => {
    const big = Array.from({ length: 3_000 }, (_, i) => `word${i}`).join(" ");
    const c = chunkBlocks([
      table({
        header: ["Item", "Notes"],
        rows: [
          ["a", "1"],
          ["big", big],
          ["z", "2"],
        ],
        caption: "Table 9",
      }),
    ]);
    expect(c.length).toBeGreaterThan(1);
    for (const x of c) expect(countTokens(x.content)).toBeLessThanOrEqual(900);
    expect(c.map((x) => x.content).join(" ")).toContain("word2999");
  });

  it("repeats no header when a headerless table is split", () => {
    const c = chunkBlocks([table({ header: null, rows: rowsOf(600) })]);
    expect(c.length).toBeGreaterThan(1);
    for (const x of c) {
      expect(x.content).not.toContain("---");
      expect(x.content.split("\n")[0]).toMatch(/^\| Item number \d+/);
    }
    expect(c.flatMap((x) => x.content.split("\n"))).toHaveLength(600);
  });

  it("keeps the caption on every piece of a split captioned table", () => {
    const c = chunkBlocks([table({ header: ["Item", "Amount"], rows: rowsOf(600), caption: "Table 3: Fees" })]);
    expect(c.length).toBeGreaterThan(1);
    for (const x of c) expect(x.caption).toBe("Table 3: Fees");
  });

  it("splits Devanagari text at the danda", () => {
    const text = Array.from({ length: 400 }, (_, i) => `यह वाक्य संख्या ${i} है।`).join(" ");
    const c = chunkBlocks(markdownToBlocks(text, 1));
    expect(c.length).toBeGreaterThan(1);
    for (const x of c) expect(x.content.endsWith("।")).toBe(true);
  });
});

describe("markdownToBlocks", () => {
  it("parses an HTML table in Markdown", () =>
    expect(markdownToBlocks("<table><tr><th>A</th></tr><tr><td>1</td></tr></table>", 3)[0]).toMatchObject({
      type: "table",
      header: ["A"],
      rows: [["1"]],
      pageStart: 3,
    }));

  it("reads a caption and a table split by blank lines", () => {
    const [b] = markdownToBlocks(
      "<table>\n<caption>Table 1: Fees</caption>\n\n<tr><th>A</th><th>B</th></tr>\n\n<tr><td>1</td><td>2</td></tr></table>",
      1,
    );
    expect(b).toMatchObject({ caption: "Table 1: Fees", header: ["A", "B"], rows: [["1", "2"]] });
  });

  it("parses a pipe table", () => {
    expect(markdownToBlocks("| A | B |\n| - | - |\n| 1 | 2 |", 1)[0]).toMatchObject({
      header: ["A", "B"],
      rows: [["1", "2"]],
    });
  });
});

describe("removeRepeatedHeadersFooters", () => {
  it("drops repeated headers and footers, including page numbers", () => {
    const pages = [1, 2, 3, 4, 5].map((n) =>
      page(
        n,
        [para("ACME CONFIDENTIAL", n), para(`Body of page ${n} text.`, n), para(`Page ${n} of 5`, n)],
        [
          "ACME CONFIDENTIAL",
          "intro line",
          `Body of page ${n} text.`,
          "closing line",
          ...(n === 3 ? ["Only here"] : []),
          `Page ${n} of 5`,
        ],
      ),
    );
    const out = removeRepeatedHeadersFooters(pages);
    for (const p of out) {
      expect(p.lines.join("|")).not.toMatch(/ACME|Page \d of/);
      expect(p.blocks.map((b) => (b.type === "paragraph" ? b.text : ""))).toEqual([`Body of page ${p.pageNo} text.`]);
    }
    expect(out[2]?.lines).toContain("Only here");
  });

  it("keeps a line that appears on one page only and trims a header glued to a paragraph", () => {
    const pages = [1, 2, 3].map((n) =>
      page(
        n,
        [para(`HDR\nBody ${n}`, n)],
        [
          "HDR",
          "filler a",
          `Body ${n}`,
          `distinct ending ${"x".repeat(n)}`,
          `another ${"y".repeat(n)}`,
          ...(n === 1 ? ["Unique"] : []),
        ],
      ),
    );
    const out = removeRepeatedHeadersFooters(pages);
    expect(out[0]?.lines).toContain("Unique");
    expect(out[1]?.blocks[0]).toMatchObject({ text: "Body 2" });
  });

  it("never strips a page number out of body text or a numbered heading", () => {
    const pages = [1, 2, 3, 4, 5, 14].map((n) => {
      const heading: Block =
        n === 14 ? { type: "heading", level: 2, text: "14 Termination", page: n } : para(`Body ${n}`, n);
      const body = para(`${n} months notice applies`, n);
      return page(
        n,
        [heading, body, para(String(n), n)],
        ["Header text", `top ${"x".repeat(n)}`, `${n} months notice applies`, `mid ${"y".repeat(n)}`, `${n}`],
      );
    });
    const out = removeRepeatedHeadersFooters(pages);
    const p3 = out.find((p) => p.pageNo === 3);
    expect(p3?.blocks).toEqual([para("Body 3", 3), para("3 months notice applies", 3)]);
    const p14 = out.find((p) => p.pageNo === 14);
    expect(p14?.blocks[0]).toEqual({ type: "heading", level: 2, text: "14 Termination", page: 14 });
    expect(p14?.blocks).toContainEqual(para("14 months notice applies", 14));
  });

  it("does nothing with fewer than 3 pages", () => {
    const pages = [1, 2].map((n) => page(n, [], ["HDR", "x"]));
    expect(removeRepeatedHeadersFooters(pages)).toEqual(pages);
  });
});

describe("mergeCrossPageTables", () => {
  const t = (header: string[] | null, p: number, rows: string[][]): Block => ({
    type: "table",
    caption: null,
    header,
    rows,
    pageStart: p,
    pageEnd: p,
  });

  it("merges a table that continues on the next page", () => {
    const out = mergeCrossPageTables([
      page(4, [para("Intro", 4), t(["A", "B", "C"], 4, [["1", "2", "3"]])], []),
      page(5, [t(null, 5, [["4", "5", "6"]]), para("After", 5)], []),
    ]);
    expect(out).toHaveLength(3);
    expect(out[1]).toMatchObject({
      type: "table",
      pageStart: 4,
      pageEnd: 5,
      header: ["A", "B", "C"],
      rows: [
        ["1", "2", "3"],
        ["4", "5", "6"],
      ],
    });
  });

  it("does not merge different column counts or different headers", () => {
    expect(mergeCrossPageTables([page(1, [t(["A"], 1, [])], []), page(2, [t(["A", "B"], 2, [])], [])])).toHaveLength(2);
    expect(mergeCrossPageTables([page(1, [t(["A"], 1, [])], []), page(2, [t(["Z"], 2, [])], [])])).toHaveLength(2);
  });

  it("merges a repeated identical header and chains across three pages", () => {
    const out = mergeCrossPageTables([
      page(1, [t(["A"], 1, [["1"]])], []),
      page(2, [t(["A"], 2, [["2"]])], []),
      page(3, [t(null, 3, [["3"]])], []),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ pageStart: 1, pageEnd: 3, rows: [["1"], ["2"], ["3"]] });
  });
});

describe("prefix", () => {
  it("builds a deterministic prefix", () =>
    expect(buildPrefix("Acme MSA", ["14 Termination"], "Table 3: Fees")).toBe(
      "Acme MSA › 14 Termination › Table 3: Fees",
    ));
  it("omits empty parts", () => expect(buildPrefix("Acme MSA", [], null)).toBe("Acme MSA"));
  it("hashes prefix + newline + content", () => {
    expect(chunkHash("p", "c")).toMatch(/^[0-9a-f]{64}$/);
    expect(chunkHash("p", "c")).toBe(chunkHash("p", "c"));
    expect(chunkHash("p", "c")).not.toBe(chunkHash("p2", "c"));
  });
});
