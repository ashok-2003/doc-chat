import { describe, expect, it } from "vitest";
import { CorruptFileError, docxToBlocks, type DocxResult } from "../../src/index.js";
import { storedZip } from "../../src/parse/docx-zip.js";

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const PACKAGE_RELS =
  '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument"' +
  ' Target="word/document.xml"/></Relationships>';

/** A minimal DOCX with the given body and styles, built at test time (the worst cases are large once unpacked). */
function docx(body: string, styles = ""): Promise<Buffer> {
  return storedZip(
    new Map([
      ["_rels/.rels", Buffer.from(PACKAGE_RELS)],
      ["word/document.xml", Buffer.from(`<w:document ${W}><w:body>${body}</w:body></w:document>`)],
      ["word/styles.xml", Buffer.from(`<w:styles ${W}>${styles}</w:styles>`)],
    ]),
  );
}

const run = (text: string, rPr = ""): string => `<w:r>${rPr ? `<w:rPr>${rPr}</w:rPr>` : ""}<w:t>${text}</w:t></w:r>`;
const para = (...runs: string[]): string => `<w:p>${runs.join("")}</w:p>`;
const paras = (count: number, runsEach: number, r: string): string => para(...Array(runsEach).fill(r)).repeat(count);
/** Character styles S0..S(n-1), each based on the one before; S0 carries `rootProps`. */
const chain = (n: number, rootProps = ""): string =>
  Array.from(
    { length: n },
    (_, i) =>
      `<w:style w:type="character" w:styleId="S${i}">` +
      (i > 0 ? `<w:basedOn w:val="S${i - 1}"/>` : rootProps ? `<w:rPr>${rootProps}</w:rPr>` : "") +
      "</w:style>",
  ).join("");
const nested = (depth: number, each: string, inner: string): string =>
  `<w:sdt><w:sdtContent>${each}`.repeat(depth) + inner + "</w:sdtContent></w:sdt>".repeat(depth);
const WHITE = '<w:color w:val="FFFFFF"/>';

/** Runs docxToBlocks and times it; any rejection must be a CorruptFileError. */
async function timed(bytes: Uint8Array): Promise<{ ms: number; result?: DocxResult; error?: unknown }> {
  const start = performance.now();
  try {
    const result = await docxToBlocks(bytes);
    return { ms: performance.now() - start, result };
  } catch (error) {
    return { ms: performance.now() - start, error };
  }
}

function finishesOrIsCorrupt(outcome: { ms: number; error?: unknown }): void {
  expect(outcome.ms).toBeLessThan(2000);
  if (outcome.error !== undefined) expect(outcome.error).toBeInstanceOf(CorruptFileError);
}

describe("docxToBlocks on adversarial structure", () => {
  it("handles 8000 runs on the tip of a 4000-style basedOn chain", async () => {
    const style = '<w:rStyle w:val="S3999"/>';
    finishesOrIsCorrupt(await timed(await docx(paras(80, 100, run("x", style)), chain(4000))));
  });

  it("resolves each style once and still applies a vanish at the root of a 200-style chain", async () => {
    const hidden = run("INJECT-CHAIN", '<w:rStyle w:val="S199"/>');
    const outcome = await timed(await docx(paras(80, 100, hidden) + para(run("keep")), chain(200, "<w:vanish/>")));
    expect(outcome.ms).toBeLessThan(2000);
    expect(outcome.result?.blocks).toEqual([{ type: "paragraph", text: "keep", page: null }]);
  });

  it("handles a 25,000-style basedOn chain", async () => {
    const outcome = await timed(await docx(para(run("x", '<w:rStyle w:val="S24999"/>')), chain(25_000)));
    finishesOrIsCorrupt(outcome);
  });

  it("handles 20,000 white runs under nested content controls", async () => {
    finishesOrIsCorrupt(await timed(await docx(nested(20_000, para(run("W", WHITE)), ""))));
  });

  it("rejects elements nested deeper than 256 levels", async () => {
    const outcome = await timed(await docx(nested(150, "", para(run("deep")))));
    expect(outcome.error).toBeInstanceOf(CorruptFileError);
  });

  it("still reads content nested 100 levels deep", async () => {
    const outcome = await timed(await docx(nested(50, "", para(run("nested", WHITE)))));
    expect(outcome.result).toEqual({ blocks: [{ type: "paragraph", text: "nested", page: null }], flagged: true });
  });
});
