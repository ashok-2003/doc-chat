import { describe, expect, it } from "vitest";
import { LIMITS, checkFileClientSide, fileKindFromName } from "../src/index.js";

describe("files", () => {
  it("maps names to kinds", () => {
    expect(fileKindFromName("A.PDF")).toBe("pdf");
    expect(fileKindFromName("x.docx")).toBe("docx");
    expect(fileKindFromName("notes.md")).toBe("md");
    expect(fileKindFromName("n.txt")).toBe("txt");
    expect(fileKindFromName("a.xlsx")).toBeNull();
    expect(fileKindFromName("a.pdf.exe")).toBeNull();
    expect(fileKindFromName("pdf")).toBeNull();
  });
  it("rejects over-size, over-count and wrong type on the client", () => {
    const empty = { documents: 0, bytes: 0 };
    expect(checkFileClientSide({ name: "a.pdf", size: LIMITS.file.maxBytes + 1 }, empty)).toMatchObject({
      ok: false,
      code: "file_too_large",
      message: "This file is larger than 25 MB.",
    });
    expect(checkFileClientSide({ name: "a.pdf", size: 10 }, { documents: 10, bytes: 0 })).toMatchObject({
      code: "quota_documents",
    });
    expect(
      checkFileClientSide({ name: "a.pdf", size: 10 }, { documents: 0, bytes: LIMITS.user.maxTotalBytes - 5 }),
    ).toMatchObject({ code: "quota_storage" });
    expect(checkFileClientSide({ name: "a.png", size: 10 }, empty)).toMatchObject({ code: "unsupported_type" });
  });
  it("accepts a valid file and returns its kind", () => {
    expect(checkFileClientSide({ name: "a.docx", size: 10 }, { documents: 9, bytes: 0 })).toEqual({
      ok: true,
      kind: "docx",
    });
  });
});
