import { describe, expect, it } from "vitest";
import { CorruptFileError } from "../../src/index.js";
import { checkRelationships } from "../../src/parse/docx-rels.js";

const T = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/";
const STRICT = "http://purl.oclc.org/ooxml/officeDocument/relationships/";
let id = 0;
const rel = (type: string, target: string, extra = ""): string =>
  `<Relationship Id="rId${++id}" Type="${type}" Target="${target}"${extra}/>`;
const rels = (...list: string[]): string =>
  `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${list.join("")}</Relationships>`;
const main = (target = "word/document.xml", type = `${T}officeDocument`): string => rels(rel(type, target));
const external = ' TargetMode="External"';

describe("checkRelationships", () => {
  it("accepts the default part paths, however the target is written", () => {
    for (const target of ["word/document.xml", "/word/document.xml", "./word/document.xml", "Word/Document.xml"]) {
      expect(() => checkRelationships(main(target), undefined)).not.toThrow();
    }
    const document = rels(
      rel(`${T}styles`, "styles.xml"),
      rel(`${T}numbering`, "/word/numbering.xml"),
      rel(`${T}footnotes`, "../word/footnotes.xml"),
      rel(`${STRICT}endnotes`, "endnotes.xml"),
      rel(`${T}comments`, "comments.xml"),
      rel(`${T}theme`, "theme/theme1.xml"), // not a part mammoth reads
      rel(`${T}hyperlink`, "https://example.com/policy", external),
    );
    expect(() => checkRelationships(main(), document)).not.toThrow();
  });

  it("rejects a package whose main part is anything but word/document.xml", () => {
    const packages = [
      main("word/main.xml"),
      main("word/main.xml", `${STRICT}officeDocument`), // mammoth ignores strict types and would read word/document.xml
      rels(rel(`${T}officeDocument`, "word/document.xml"), rel(`${T}officeDocument`, "word/main.xml")),
      rels(), // no main part at all
      main("https://example.com/document.xml", `${T}officeDocument`),
    ];
    for (const pkg of packages) expect(() => checkRelationships(pkg, undefined)).toThrow(CorruptFileError);
    expect(() => checkRelationships(undefined, undefined)).toThrow(CorruptFileError);
  });

  it("rejects styles, numbering, notes or comments stored anywhere but their default path", () => {
    const moved: [string, string][] = [
      ["styles", "styles2.xml"],
      ["numbering", "lists/numbering.xml"],
      ["footnotes", "notes.xml"],
      ["endnotes", "../endnotes.xml"],
      ["comments", "comments2.xml"],
    ];
    for (const [name, target] of moved) {
      expect(() => checkRelationships(main(), rels(rel(`${T}${name}`, target)))).toThrow(CorruptFileError);
      expect(() => checkRelationships(main(), rels(rel(`${STRICT}${name}`, target)))).toThrow(CorruptFileError);
    }
    const remote = rels(rel(`${T}styles`, "https://example.com/styles.xml", external));
    expect(() => checkRelationships(main(), remote)).toThrow(CorruptFileError);
  });

  it("rejects relationship files that are not well-formed XML", () => {
    expect(() => checkRelationships("<Relationships", undefined)).toThrow(CorruptFileError);
    expect(() => checkRelationships(main(), '<!DOCTYPE r [<!ENTITY a "b">]><Relationships/>')).toThrow(
      CorruptFileError,
    );
  });
});
