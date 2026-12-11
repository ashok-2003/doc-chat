import { LIMITS } from "@doc-chat/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { CorruptFileError, docxToBlocks } from "../../src/index.js";
import { fx } from "./fx.js";

// Each test file runs in its own process, so the peak resident size measures this file's work only.
const peakBytes = (): number => process.resourceUsage().maxRSS * 1024;
const CAP = LIMITS.docx.maxUncompressedBytes;

describe("docxToBlocks against lying zips", () => {
  beforeAll(async () => {
    await docxToBlocks(fx("policy.docx")); // load mammoth and friends before measuring
  });

  it("rejects a document.xml that inflates past its declared size, with bounded memory", async () => {
    const before = peakBytes();
    await expect(docxToBlocks(fx("lying-size.docx"))).rejects.toBeInstanceOf(CorruptFileError);
    expect(peakBytes() - before).toBeLessThan(2 * CAP); // it inflates to 3 x CAP if nothing stops it
  });

  it("rejects central-directory records past the end record's count, with bounded memory", async () => {
    const before = peakBytes();
    await expect(docxToBlocks(fx("hidden-records.docx"))).rejects.toBeInstanceOf(CorruptFileError);
    expect(peakBytes() - before).toBeLessThan(2 * CAP);
  });
});
