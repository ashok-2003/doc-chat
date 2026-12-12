import { describe, expect, it } from "vitest";
import type { ItemResult, RunFile } from "../src/metrics.js";
import { summarize } from "../src/metrics.js";
import { renderAblation } from "../src/report.js";

const result = (o: Partial<ItemResult>): ItemResult => ({
  id: "x",
  category: "exact",
  lang: "en",
  answerable: true,
  status: "answered",
  answered: true,
  claims: [{ text: "c", citations: [1] }],
  citations: [{ quote: "q", valid: true }],
  retrieval: { before: [0, 1], after: null, topRerank: null },
  judgeSufficient: null,
  missing: null,
  correct: true,
  correctReason: "ok",
  injectionPass: null,
  latencyMs: 1,
  ...o,
});

const run = (config: RunFile["config"], results: ItemResult[]): RunFile => ({
  config,
  date: "2026-12-12",
  provider: "gemini",
  models: { generator: "g", judge: "j", embedder: "e", reranker: "r" },
  gate: { abstainBelow: 0.2, answerAbove: 0.5 },
  costUsd: 1.5,
  summary: summarize(results),
  results,
});

describe("summarize", () => {
  it("computes the table's numbers from the items", () => {
    const s = summarize([
      result({}),
      result({
        correct: false,
        answered: false,
        status: "insufficient",
        retrieval: { before: [0, 0], after: null, topRerank: null },
      }),
      result({ answerable: false, category: "unanswerable", answered: true, correct: false }),
      result({
        answerable: false,
        category: "unanswerable",
        answered: false,
        correct: true,
        claims: [],
        citations: [],
      }),
    ]);
    expect(s.correctness).toBe(0.5);
    expect(s.coverage).toBe(0.5);
    expect(s.falseAnswerRate).toBe(0.5);
    expect(s.selectiveAccuracy).toBeCloseTo(1 / 2);
    expect(s.recall.before["5"]).toBe(0.5);
    expect(s.mrr.before).toBeCloseTo(0.25);
    expect(s.recall.after).toBeNull();
  });
});

describe("renderAblation", () => {
  it("shows a config with no results as not run", () => {
    const md = renderAblation({ vector: run("vector", [result({})]) });
    expect(md).toContain("| Vector only | 100.0%");
    expect(md).toContain("| Hybrid + rerank | not run |");
  });

  it("says so when hybrid does not beat vector and when the gates do not cut false answers", () => {
    const hit = (b: number[]) => result({ retrieval: { before: b, after: null, topRerank: null } });
    const falseAns = result({ answerable: false, category: "unanswerable", answered: true, correct: false });
    const md = renderAblation({
      vector: run("vector", [hit([1])]),
      hybrid: run("hybrid", [hit([0, 0, 0, 0, 0, 0, 0, 0, 0, 0])]),
      rerank: run("rerank", [falseAns]),
      full: run("full", [falseAns]),
    });
    expect(md).toContain("Hybrid did **not** beat vector-only");
    expect(md).toContain("The gates did **not** cut the false-answer rate");
  });

  it("shows before and after rerank in the retrieval table", () => {
    const md = renderAblation({
      rerank: run("rerank", [result({ retrieval: { before: [0, 1], after: [1, 0], topRerank: 0.9 } })]),
    });
    expect(md).toMatch(/\| Hybrid \+ rerank \| 100\.0% → 100\.0% \|/);
    expect(md).toContain("0.500 → 1.000");
  });
});
