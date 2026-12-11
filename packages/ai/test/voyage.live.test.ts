// Real Voyage call. Runs only when VOYAGE_API_KEY is set.
import { describe, expect, it } from "vitest";
import { createVoyageReranker, type Usage } from "../src/index.js";

const key = process.env.VOYAGE_API_KEY;

describe.skipIf(!key)("Voyage live", () => {
  it("ranks the relevant document first", async () => {
    const usage: Usage[] = [];
    const r = createVoyageReranker({ apiKey: key ?? "", onUsage: (u) => void usage.push(u) });
    const got = await r.rerank(
      "What is the late fee?",
      ["The board meets quarterly.", "The late fee is ₹500 a month.", "विलंब शुल्क ५०० रुपये है।"],
      2,
    );
    expect(got).toHaveLength(2);
    expect(got[0]!.index).not.toBe(0);
    expect(got[0]!.score).toBeGreaterThanOrEqual(got[1]!.score);
    expect(usage).toMatchObject([{ kind: "rerank", model: "rerank-3-lite" }]);
    expect(usage[0]!.inputTokens).toBeGreaterThan(0);
  }, 30_000);
});
