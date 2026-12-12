import { describe, expect, it } from "vitest";
import { evaluate, grid, pick, type CalibrationItem } from "../src/calibrate.js";

const item = (o: Partial<CalibrationItem> & { topRerank: number | null }): CalibrationItem => ({
  answerable: true,
  answered: true,
  right: true,
  judgeSufficient: true,
  ...o,
});

// High scores are right answers; low scores are false answers or wrong ones.
const items: CalibrationItem[] = [
  item({ topRerank: 0.9 }),
  item({ topRerank: 0.8 }),
  item({ topRerank: 0.7 }),
  item({ topRerank: 0.6 }),
  item({ topRerank: 0.4, right: false }),
  item({ topRerank: 0.3, answerable: false, right: false }),
  item({ topRerank: 0.1, answerable: false, right: false }),
  item({ topRerank: 0.05, answerable: false, right: false }),
];

describe("evaluate", () => {
  it("answers at or above answerAbove, refuses below abstainBelow", () => {
    const c = evaluate(items, { abstainBelow: 0.5, answerAbove: 0.5 });
    expect(c.answered).toBe(4);
    expect(c.coverage).toBe(0.8);
    expect(c.selectiveAccuracy).toBe(1);
    expect(c.falseAnswers).toBe(0);
  });

  it("in the judge band the recorded verdict decides, and a missing verdict goes on to answer", () => {
    const band = [
      item({ topRerank: 0.5, judgeSufficient: false }),
      item({ topRerank: 0.5, judgeSufficient: null }),
      item({ topRerank: 0.5 }),
    ];
    const c = evaluate(band, { abstainBelow: 0.2, answerAbove: 0.8 });
    expect(c.answered).toBe(2);
    expect(c.coverage).toBeCloseTo(2 / 3);
  });

  it("an item the generator never answered stays unanswered whatever the gate says", () => {
    const c = evaluate([item({ topRerank: 0.9, answered: false, right: false })], { abstainBelow: 0, answerAbove: 0 });
    expect(c.answered).toBe(0);
  });

  it("an answered unanswerable item counts as a false answer and lowers accuracy", () => {
    const c = evaluate(items, { abstainBelow: 0, answerAbove: 0 });
    expect(c.falseAnswers).toBe(3);
    expect(c.selectiveAccuracy).toBeCloseTo(4 / 8);
  });
});

describe("pick", () => {
  it("takes the highest coverage that still reaches 95% selective accuracy", () => {
    const { best, met } = pick(grid(items));
    expect(met).toBe(true);
    expect(best.coverage).toBe(0.8);
    expect(best.selectiveAccuracy).toBeGreaterThanOrEqual(0.95);
    // 0.4 is a wrong answer: it must be refused, so the threshold sits above it.
    expect(best.abstainBelow).toBeGreaterThan(0.4);
  });

  it("reports that the target is not met and returns the most accurate pair", () => {
    const bad = [item({ topRerank: 0.9, right: false }), item({ topRerank: 0.8 }), item({ topRerank: 0.1 })];
    const { best, met } = pick(grid(bad));
    expect(met).toBe(false);
    // The wrong answer scores highest, so no threshold can refuse it and keep the others: best is answering all.
    expect(best.selectiveAccuracy).toBeCloseTo(2 / 3);
  });
});
