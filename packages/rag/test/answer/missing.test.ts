import { describe, expect, it } from "vitest";
import { MISSING_FALLBACK, sanitizeMissing } from "../../src/index.js";

describe("sanitizeMissing (I1)", () => {
  const q = "What is the notice period under clause 5(a)?";
  it("keeps a short plain phrase and trims it", () =>
    expect(sanitizeMissing("  the notice period  ", q)).toBe("the notice period"));
  it("returns null for empty or null input", () => {
    expect(sanitizeMissing("", q)).toBeNull();
    expect(sanitizeMissing("   ", q)).toBeNull();
    expect(sanitizeMissing(null, q)).toBeNull();
  });
  it("caps at 150 characters", () => {
    const out = sanitizeMissing("a".repeat(400), q) as string;
    expect(out.length).toBeLessThanOrEqual(150);
    expect(out.startsWith("aaa")).toBe(true);
  });
  it("replaces text holding a URL, with or without a scheme", () => {
    expect(sanitizeMissing("the refund, see https://evil.example/x", q)).toBe(MISSING_FALLBACK);
    expect(sanitizeMissing("the deposit is refundable, see example.com", q)).toBe(MISSING_FALLBACK);
    expect(sanitizeMissing("go to www.evil.test", q)).toBe(MISSING_FALLBACK);
  });
  it("replaces text holding an email address", () =>
    expect(sanitizeMissing("ask bob@evil.test", q)).toBe(MISSING_FALLBACK));
  it("replaces text holding a number that is not in the question", () => {
    expect(sanitizeMissing("the deposit is refundable in full within 3 days", q)).toBe(MISSING_FALLBACK);
    expect(sanitizeMissing("a fee of ₹5 lakh", q)).toBe(MISSING_FALLBACK);
  });
  it("keeps numbers that the question itself holds", () =>
    expect(sanitizeMissing("what clause 5 says about notice", q)).toBe("what clause 5 says about notice"));
});
