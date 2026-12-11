import { describe, expect, it } from "vitest";
import { textToBlocks } from "../../src/index.js";

describe("textToBlocks", () => {
  it("splits TXT into paragraphs on blank lines", () => {
    expect(textToBlocks("\ufeffFirst line\r\nsecond line\r\n\r\n\n  Next paragraph  \n \t\nLast", "txt")).toEqual([
      { type: "paragraph", text: "First line\nsecond line", page: null },
      { type: "paragraph", text: "Next paragraph", page: null },
      { type: "paragraph", text: "Last", page: null },
    ]);
  });

  it("never makes headings from TXT", () => {
    expect(textToBlocks("# Not a heading\n\nBody", "txt")).toEqual([
      { type: "paragraph", text: "# Not a heading", page: null },
      { type: "paragraph", text: "Body", page: null },
    ]);
    expect(textToBlocks(" \n\n ", "txt")).toEqual([]);
  });

  it("reads MD through the Markdown block parser", () => {
    expect(
      textToBlocks("# Policy\r\n\r\nIntro.\r\n\r\n| Grade | Allowance |\r\n|---|---|\r\n| A | 5,000 |", "md"),
    ).toEqual([
      { type: "heading", level: 1, text: "Policy", page: null },
      { type: "paragraph", text: "Intro.", page: null },
      {
        type: "table",
        caption: null,
        header: ["Grade", "Allowance"],
        rows: [["A", "5,000"]],
        pageStart: null,
        pageEnd: null,
      },
    ]);
  });
});
