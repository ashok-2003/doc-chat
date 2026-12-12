import { describe, expect, it } from "vitest";
import { openPageRenderer, readPdfTextLayer, renderPagePng, routePages } from "../../src/index.js";
import { fx } from "./fx.js";

const throwingLoader = async (): Promise<never> => {
  throw new Error("native binding failed to load");
};

const route = async (name: string, opts?: Parameters<typeof routePages>[2]) => {
  const bytes = fx(name);
  return routePages(bytes, await readPdfTextLayer(bytes), opts);
};

describe("routePages", () => {
  it("routes scanned, garbled, table and two-column pages as hard and plain prose as easy", async () => {
    const r = await route("hard.pdf");
    expect(r.map((p) => p.hard)).toEqual([false, true, true, true, true]);
    expect(r[0]!.reasons).toEqual([]);
    expect(r[1]!.reasons).toEqual(expect.arrayContaining(["no-text", "scanned"]));
    expect(r[2]!.reasons).toContain("garbled");
    expect(r[3]!.reasons).toContain("table-likely");
    expect(r[4]!.reasons).toContain("multi-column");
  });

  it("routes pages with invisible text as hard", async () => {
    const r = await route("hidden.pdf");
    expect(r[0]).toMatchObject({ pageNo: 1, hard: true });
    expect(r[0]!.reasons).toContain("invisible-text");
  });

  it("falls back to the heuristic router when LiteParse is unavailable", async () => {
    const r = await route("hard.pdf", { loadChecker: throwingLoader });
    expect(r.map((p) => p.hard)).toEqual([false, true, true, true, true]);
    expect(r[1]!.reasons).toEqual(expect.arrayContaining(["no-text", "scanned"]));
    expect(r[2]!.reasons).toContain("garbled");
    expect(r[3]!.reasons).toContain("table-likely");
    expect(r[4]!.reasons).toContain("multi-column");
  });

  it("takes the layout verdict from the checker when it loads", async () => {
    const r = await route("headings.pdf", {
      loadChecker: async () => ({
        isComplex: async () => [{ pageNumber: 2, needsOcr: false, reasons: [], layout: { reasons: ["table-likely"] } }],
      }),
    });
    expect(r.map((p) => p.hard)).toEqual([false, true, false]);
    expect(r[1]!.reasons).toEqual(["table-likely"]);
  });

  it("also falls back when the checker loads but fails on the file", async () => {
    const r = await route("hard.pdf", {
      loadChecker: async () => ({
        isComplex: async () => {
          throw new Error("pdfium failed");
        },
      }),
    });
    expect(r[3]!.reasons).toContain("table-likely");
  });

  it("routes a page whose text layer holds Devanagari as hard", async () => {
    const [page] = await readPdfTextLayer(fx("headings.pdf"));
    const hindi = { ...page!, text: `${page!.text}\nनोटिस अवधि तीस दिन है`, charCount: 200 };
    const [r] = await routePages(fx("headings.pdf"), [hindi], { loadChecker: throwingLoader });
    expect(r!.reasons).toContain("devanagari");
  });
});

describe("renderPagePng", () => {
  it("renders a page as a PNG", async () => {
    const png = await renderPagePng(fx("hard.pdf"), 4);
    expect([...png.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
    expect(png.length).toBeGreaterThan(1000);
  });
});

describe("openPageRenderer", () => {
  it("renders a page once and hands the same PNG back until it is released", async () => {
    const r = await openPageRenderer(fx("hard.pdf"));
    try {
      const a = await r.png(4);
      expect(await r.png(4)).toBe(a);
      r.release(4);
      expect(await r.png(4)).not.toBe(a);
    } finally {
      await r.close();
    }
  });

  it("shrinks the scale until the PNG fits the byte limit", async () => {
    const big = await renderPagePng(fx("hard.pdf"), 4);
    const limit = Math.floor(big.length / 2);
    const r = await openPageRenderer(fx("hard.pdf"), { maxBytes: limit });
    try {
      expect((await r.png(4)).length).toBeLessThanOrEqual(limit);
    } finally {
      await r.close();
    }
  });
});
