import { describe, expect, it } from "vitest";
import { sniffKind } from "../../src/index.js";

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const join = (...parts: Uint8Array[]): Uint8Array => Uint8Array.from(parts.flatMap((p) => [...p]));
const pdfHead = enc("%PDF-1.7\n%\u00e2\u00e3\u00cf\u00d3\n1 0 obj\n<< /Type /Catalog >>");
const exeHead = Uint8Array.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00, 0x04, 0x00, 0x00, 0x00, 0xff, 0xff]);
const zipHead = Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00, 0x08, 0x00, 0x00, 0x00, 0x21, 0x00]);

describe("sniffKind", () => {
  it("sniffs by bytes, not name", () => {
    expect(sniffKind(pdfHead, "a.txt")).toBe("pdf");
    expect(sniffKind(exeHead, "a.pdf")).toBeNull();
  });

  it("finds %PDF- only within the first 1024 bytes", () => {
    expect(sniffKind(join(enc(" ".repeat(1019)), enc("%PDF-1.4")), "a.pdf")).toBe("pdf");
    expect(sniffKind(join(enc(" ".repeat(1020)), enc("%PDF-1.4")), "a.pdf")).toBeNull();
  });

  it("needs the zip signature and a .docx name for DOCX", () => {
    expect(sniffKind(zipHead, "Policy.DOCX")).toBe("docx");
    expect(sniffKind(zipHead, "archive.zip")).toBeNull();
    expect(sniffKind(zipHead, "notes.txt")).toBeNull();
    expect(sniffKind(enc("plain words"), "fake.docx")).toBeNull();
  });

  it("accepts UTF-8 text without NUL bytes only under a .txt or .md name", () => {
    const hindi = enc("# Niyam\n\u0928\u093f\u092f\u092e \u0967\u0968");
    expect(sniffKind(hindi, "notes.md")).toBe("md");
    expect(sniffKind(hindi, "notes.TXT")).toBe("txt");
    expect(sniffKind(hindi.slice(0, hindi.length - 1), "cut-mid-character.txt")).toBe("txt"); // a head may end mid-character
    expect(sniffKind(hindi, "notes.csv")).toBeNull();
    expect(sniffKind(enc("a\u0000b"), "nul.txt")).toBeNull();
    expect(sniffKind(Uint8Array.from([0x68, 0x69, 0xff, 0xfe, 0x21]), "latin.txt")).toBeNull();
    expect(sniffKind(new Uint8Array(0), "empty.txt")).toBe("txt");
  });
});
