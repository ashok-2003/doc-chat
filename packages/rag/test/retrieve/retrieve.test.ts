import { describe, expect, it } from "vitest";
import { buildContextUnits, countTokens, mmr } from "../../src/index.js";
import { cand } from "../helpers.js";

describe("mmr", () => {
  it("removes near-duplicates and keeps order of relevance", () => {
    const a = cand({ content: "a", embedding: [1, 0], rerank: 0.9 });
    const dup = cand({ content: "dup", embedding: [1, 0.01], rerank: 0.8 });
    const b = cand({ content: "b", embedding: [0, 1], rerank: 0.5 });
    const c = cand({ content: "c", embedding: [0.6, 0.8], rerank: 0.7 });
    const out = mmr([b, dup, c, a], 3, 0.7).map((x) => x.content);
    expect(out).not.toContain("dup");
    expect(out[0]).toBe("a");
    expect(out).toHaveLength(3);
  });
  it("uses rrf when rerank is null and respects k", () => {
    const x = cand({ content: "x", embedding: [1, 0], rrf: 0.03 });
    const y = cand({ content: "y", embedding: [0, 1], rrf: 0.01 });
    expect(mmr([y, x], 1, 0.7).map((c) => c.content)).toEqual(["x"]);
  });
});

describe("buildContextUnits", () => {
  const ch = (ordinal: number, words: number, over = {}) =>
    cand({ ordinal, content: Array(words).fill("word").join(" "), ...over });
  const caps = { perUnitTokens: 1500, totalTokens: 8000 };

  it("stays within one heading section, nearest ordinals first, contiguous", () => {
    const hit = ch(5, 10);
    const pool = [ch(4, 10), ch(6, 10), ch(3, 10, { headingPath: ["Other"] }), ch(7, 10, { versionId: "v2" })];
    const [u] = buildContextUnits([hit], pool, caps);
    expect(u?.ref).toBe("S1");
    expect(u?.chunks.map((c) => c.ordinal)).toEqual([4, 5, 6]);
  });
  it("respects the per-unit token cap", () => {
    const per = countTokens(ch(0, 100).content);
    const [u] = buildContextUnits([ch(5, 100)], [ch(4, 100), ch(6, 100), ch(3, 100), ch(7, 100)], {
      perUnitTokens: per * 3,
      totalTokens: 8000,
    });
    expect(u?.chunks.map((c) => c.ordinal)).toEqual([4, 5, 6]);
  });
  it("respects the overall cap and never reuses a chunk", () => {
    const per = countTokens(ch(0, 100).content);
    const hits = [ch(5, 100), ch(6, 100), ch(20, 100)];
    const units = buildContextUnits(hits, [ch(4, 100), ch(7, 100)], { perUnitTokens: 1500, totalTokens: per * 4 });
    const all = units.flatMap((u) => u.chunks.map((c) => c.ordinal));
    expect(new Set(all).size).toBe(all.length);
    expect(units[0]?.chunks.map((c) => c.ordinal)).toEqual([4, 5]);
    expect(units[1]?.chunks.map((c) => c.ordinal)).toEqual([6, 7]);
    expect(units).toHaveLength(2);
    expect(units.map((u) => u.ref)).toEqual(["S1", "S2"]);
  });
});
