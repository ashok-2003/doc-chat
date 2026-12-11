import { describe, expect, it } from "vitest";
import { MODELS, PRICES, costOf } from "../src/index.js";

describe("cost", () => {
  it("prices a call", () => expect(costOf("rerank-3-lite", 1_000_000, 0)).toBeCloseTo(PRICES["rerank-3-lite"].inPerM));

  it("charges input and output (thinking included) at their own rates", () => {
    const p = PRICES[MODELS.flash];
    expect(costOf(MODELS.flash, 2_000, 500)).toBeCloseTo((2_000 * p.inPerM + 500 * p.outPerM) / 1_000_000, 12);
  });

  it("refuses to price an unknown model instead of returning $0", () => {
    expect(() => costOf("gemini-unknown", 10, 10)).toThrow(/gemini-unknown/);
    expect(() => costOf("toString", 10, 10)).toThrow();
  });

  it("pins the models the spec names and prices every one of them", () => {
    expect(MODELS).toMatchObject({ embed: "gemini-embedding-2", rerank: "rerank-3-lite", checkedOn: "2026-12-12" });
    for (const model of [MODELS.flash, MODELS.flashLite, MODELS.embed, MODELS.rerank]) {
      expect(costOf(model, 1_000_000, 0)).toBeGreaterThan(0);
    }
  });
});
