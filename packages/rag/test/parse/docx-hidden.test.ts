import { describe, expect, it } from "vitest";
import { CorruptFileError } from "../../src/index.js";
import { createRunFilter } from "../../src/parse/docx-hidden.js";

const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const doc = (body: string, ns = W): string =>
  `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="${ns}"><w:body>${body}</w:body></w:document>`;
const run = (text: string, rPr = ""): string => `<w:r>${rPr ? `<w:rPr>${rPr}</w:rPr>` : ""}<w:t>${text}</w:t></w:r>`;
const para = (...runs: string[]): string => `<w:p>${runs.join("")}</w:p>`;
const texts = (xml: string): string[] => [...xml.matchAll(/<(?:\w+:)?t(?:\s[^>]*)?>([^<]*)</gu)].map((m) => m[1]!);
const styles = (inner: string): string => `<?xml version="1.0"?><w:styles xmlns:w="${W}">${inner}</w:styles>`;

describe("createRunFilter", () => {
  it("drops runs hidden by direct formatting and keeps runs marked visible", () => {
    const out = createRunFilter()(
      doc(
        para(
          run("keep"),
          run("V1", "<w:vanish/>"),
          run("keep-false", '<w:vanish w:val="false"/>'),
          run("keep-0", '<w:vanish w:val="0"/>'),
          run("V2", "<w:specVanish/>"),
          run("T1", '<w:sz w:val="1"/>'),
          run("T2", '<w:sz w:val="0.5pt"/>'),
          run("keep-1pt", '<w:sz w:val="2"/>'),
        ),
      ),
    );
    expect(texts(out.xml)).toEqual(["keep", "keep-false", "keep-0", "keep-1pt"]);
    expect(out.white).toBe(false);
  });

  it("reads elements by namespace, not by prefix", () => {
    const other = `<x:r xmlns:x="${W}"><x:rPr><x:vanish/></x:rPr><x:t>V3</x:t></x:r>`;
    expect(texts(createRunFilter()(doc(para(run("keep"), other))).xml)).toEqual(["keep"]);
    const strict = "http://purl.oclc.org/ooxml/wordprocessingml/main";
    expect(texts(createRunFilter()(doc(para(run("keep"), run("V4", "<w:vanish/>")), strict)).xml)).toEqual(["keep"]);
  });

  it("ignores old formatting kept for tracked changes", () => {
    const changed = run("keep", '<w:rPrChange w:id="1" w:author="a"><w:rPr><w:vanish/></w:rPr></w:rPrChange>');
    expect(texts(createRunFilter()(doc(para(changed))).xml)).toEqual(["keep"]);
  });

  it("drops a hidden run inside a text box without touching the run around it", () => {
    const box =
      '<w:r><w:t>outer</w:t><w:pict><v:textbox xmlns:v="urn:schemas-microsoft-com:vml"><w:txbxContent>' +
      para(run("V5", "<w:vanish/>"), run("inner")) +
      "</w:txbxContent></v:textbox></w:pict></w:r>";
    expect(texts(createRunFilter()(doc(para(box))).xml)).toEqual(["outer", "inner"]);
  });

  it("applies hidden formatting from character styles, paragraph styles and document defaults", () => {
    const filter = createRunFilter(
      styles(
        '<w:style w:type="character" w:styleId="Hider"><w:rPr><w:vanish/></w:rPr></w:style>' +
          '<w:style w:type="character" w:styleId="Secret"><w:basedOn w:val="Hider"/></w:style>' +
          '<w:style w:type="paragraph" w:styleId="Small"><w:rPr><w:sz w:val="1"/></w:rPr></w:style>',
      ),
    );
    const small = (...runs: string[]): string => `<w:p><w:pPr><w:pStyle w:val="Small"/></w:pPr>${runs.join("")}</w:p>`;
    const out = filter(
      doc(
        para(run("keep"), run("S1", '<w:rStyle w:val="Secret"/>')) +
          small(run("S2"), run("keep-22", '<w:sz w:val="22"/>')),
      ),
    );
    expect(texts(out.xml)).toEqual(["keep", "keep-22"]);

    const defaults = createRunFilter(
      styles("<w:docDefaults><w:rPrDefault><w:rPr><w:vanish/></w:rPr></w:rPrDefault></w:docDefaults>"),
    );
    expect(texts(defaults(doc(para(run("D1"), run("keep", '<w:vanish w:val="0"/>')))).xml)).toEqual(["keep"]);
  });

  it("rejects styles based on each other in a loop and ignores a style based on itself", () => {
    const loop = styles(
      '<w:style w:type="character" w:styleId="A"><w:basedOn w:val="B"/></w:style>' +
        '<w:style w:type="character" w:styleId="B"><w:basedOn w:val="A"/></w:style>',
    );
    expect(() => createRunFilter(loop)(doc(para(run("x", '<w:rStyle w:val="A"/>'))))).toThrow(CorruptFileError);
    const self = styles(
      '<w:style w:type="character" w:styleId="Me"><w:basedOn w:val="Me"/><w:rPr><w:vanish/></w:rPr></w:style>',
    );
    const out = createRunFilter(self)(doc(para(run("keep"), run("M1", '<w:rStyle w:val="Me"/>'))));
    expect(texts(out.xml)).toEqual(["keep"]);
  });

  it("flags visible white text unless it sits on a shaded background", () => {
    const white = '<w:color w:val="FFFFFF"/>';
    const filter = createRunFilter();
    expect(filter(doc(para(run("plain"), run("W1", white)))).white).toBe(true);
    expect(
      filter(doc(para(run("plain"), `<w:r><w:rPr>${white}</w:rPr><w:t xml:space="preserve">  </w:t></w:r>`))).white,
    ).toBe(false);
    expect(filter(doc(para(run("W2", `${white}<w:vanish/>`)))).white).toBe(false); // dropped, so not shown
    expect(filter(doc(para(run("W3", `${white}<w:highlight w:val="black"/>`)))).white).toBe(false);
    const shadedCell = `<w:tbl><w:tr><w:tc><w:tcPr><w:shd w:val="clear" w:fill="1F3864"/></w:tcPr>${para(run("W4", white))}</w:tc></w:tr></w:tbl>`;
    expect(filter(doc(shadedCell)).white).toBe(false);
    const whiteCell = `<w:tbl><w:tr><w:tc><w:tcPr><w:shd w:val="clear" w:fill="FFFFFF"/></w:tcPr>${para(run("W5", white))}</w:tc></w:tr></w:tbl>`;
    expect(filter(doc(whiteCell)).white).toBe(true);
    // the second run in a cell reuses the cell's context; a white run after the table does not
    const twoRuns = shadedCell.replace("</w:p>", `${run("W6", white)}</w:p>`);
    expect(filter(doc(twoRuns)).white).toBe(false);
    expect(filter(doc(twoRuns + para(run("W7", white)))).white).toBe(true);
  });

  it("rejects a DOCTYPE and malformed XML", () => {
    const withDoctype = `<?xml version="1.0"?><!DOCTYPE d [<!ENTITY x "y">]><w:document xmlns:w="${W}"/>`;
    expect(() => createRunFilter()(withDoctype)).toThrow(CorruptFileError);
    expect(() => createRunFilter()(`<w:document xmlns:w="${W}"><w:body>`)).toThrow(CorruptFileError);
  });
});
