// Evals that fit a daily free quota: results are written as items finish, a run resumes from them, and a spent daily
// quota stops the run cleanly (exit code 3) instead of failing it.
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QuotaExhaustedError } from "@doc-chat/ai";
import { describe, expect, it } from "vitest";
import {
  appendResult,
  chargeItem,
  EXIT_QUOTA,
  finishedResults,
  itemsCostUsd,
  latestPartial,
  partialPath,
  quotaStopMessage,
  readPartial,
  runItems,
  startMessage,
  withItemCost,
} from "../src/partial.js";
import { estimateRunCostUsd, readEnv } from "../src/run.js";
import type { ItemResult } from "../src/metrics.js";
import type { GoldenItem } from "../src/schema.js";

const dir = () => mkdtempSync(join(tmpdir(), "evals-partial-"));
const item = (id: string): GoldenItem => ({
  id,
  question: `q ${id}`,
  lang: "en",
  category: "exact",
  files: [],
  answerable: true,
  answer: "a",
  evidence: [],
});
const result = (id: string, status: ItemResult["status"] = "answered"): ItemResult => ({
  id,
  category: "exact",
  lang: "en",
  answerable: true,
  status,
  answered: status === "answered",
  claims: [],
  citations: [],
  retrieval: { before: [], after: null, topRerank: null },
  judgeSufficient: null,
  missing: null,
  correct: status === "answered",
  correctReason: "r",
  injectionPass: null,
  latencyMs: 1,
});

describe("partial files", () => {
  it("lives under results/partial as {config}-{date}.jsonl, and partial/ is git-ignored", () => {
    expect(partialPath("full", "2026-12-12").replaceAll("\\", "/")).toMatch(
      /evals\/results\/partial\/full-2026-12-12\.jsonl$/,
    );
    const ignore = readFileSync(new URL("../../.gitignore", import.meta.url), "utf8");
    expect(ignore).toContain("evals/results/partial/");
  });

  it("appends one JSON line per result and reads them back, creating the folder", () => {
    const path = join(dir(), "nested", "full-2026-12-12.jsonl");
    appendResult(path, result("a"));
    appendResult(path, result("b", "insufficient"));
    expect(readFileSync(path, "utf8").trim().split("\n")).toHaveLength(2);
    expect(readPartial(path).map((r) => r.id)).toEqual(["a", "b"]);
    expect(readPartial(join(dir(), "missing.jsonl"))).toEqual([]);
  });

  it("skips a torn last line (a run killed mid-write)", () => {
    const path = join(dir(), "full-2026-12-12.jsonl");
    appendResult(path, result("a"));
    appendFileSync(path, '{"id":"b","cate');
    expect(readPartial(path).map((r) => r.id)).toEqual(["a"]);
  });

  it("finished results leave out items that errored, so a resume tries them again; the last record of an id wins", () => {
    const done = finishedResults([result("a"), result("b", "error"), result("c"), result("a", "insufficient")]);
    expect([...done.keys()]).toEqual(["a", "c"]);
    expect(done.get("a")?.status).toBe("insufficient");
  });

  it("--resume without a file picks the newest partial of that config only", () => {
    const d = dir();
    for (const f of [
      "full-2026-12-10.jsonl",
      "full-2026-12-12.jsonl",
      "rerank-2026-12-13.jsonl",
      "full-2026-12-11.jsonl",
    ])
      writeFileSync(join(d, f), "");
    mkdirSync(join(d, "x"));
    expect(latestPartial("full", d)).toBe(join(d, "full-2026-12-12.jsonl"));
    expect(latestPartial("vector", d)).toBeNull();
    expect(latestPartial("full", join(d, "nope"))).toBeNull();
  });
});

describe("runItems", () => {
  const items = ["a", "b", "c", "d", "e"].map(item);

  it("runs items one after another when concurrency is 1, recording each as it finishes", async () => {
    const order: string[] = [];
    const recorded: string[] = [];
    const out = await runItems({
      items,
      finished: new Map(),
      concurrency: 1,
      run: async (i) => {
        order.push(`start ${i.id}`);
        await new Promise((r) => setTimeout(r, 1));
        order.push(`end ${i.id}`);
        return result(i.id);
      },
      record: (r) => recorded.push(r.id),
    });
    expect(order).toEqual(items.flatMap((i) => [`start ${i.id}`, `end ${i.id}`]));
    expect(recorded).toEqual(["a", "b", "c", "d", "e"]);
    expect(out.quota).toBeNull();
    expect(out.results.map((r) => r.id)).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("stops cleanly on a daily quota: finished items are kept, no further item starts", async () => {
    const started: string[] = [];
    const recorded: string[] = [];
    const retryAt = new Date("2026-12-13T08:00:00Z");
    const out = await runItems({
      items,
      finished: new Map(),
      concurrency: 1,
      run: async (i) => {
        started.push(i.id);
        if (i.id === "c") throw new QuotaExhaustedError(retryAt);
        return result(i.id);
      },
      record: (r) => recorded.push(r.id),
    });
    expect(started).toEqual(["a", "b", "c"]);
    expect(recorded).toEqual(["a", "b"]);
    expect(out.quota?.retryAt).toEqual(retryAt);
    expect(out.results.map((r) => r.id)).toEqual(["a", "b"]);
  });

  it("skips items that are finished, and returns the whole list in item order when every item is done", async () => {
    const ran: string[] = [];
    const finished = finishedResults([result("b"), result("d")]);
    const out = await runItems({
      items,
      finished,
      concurrency: 1,
      run: async (i) => {
        ran.push(i.id);
        return result(i.id);
      },
      record: () => {},
    });
    expect(ran).toEqual(["a", "c", "e"]);
    expect(out.results.map((r) => r.id)).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("with concurrency above 1 a quota stops new items; those in flight still finish", async () => {
    const started: string[] = [];
    const out = await runItems({
      items,
      finished: new Map(),
      concurrency: 2,
      run: async (i) => {
        started.push(i.id);
        await new Promise((r) => setTimeout(r, i.id === "a" ? 20 : 1));
        if (i.id === "b") throw new QuotaExhaustedError(new Date("2026-12-13T08:00:00Z"));
        return result(i.id);
      },
      record: () => {},
    });
    expect(started).toEqual(["a", "b"]);
    expect(out.results.map((r) => r.id)).toEqual(["a"]);
    expect(out.quota).not.toBeNull();
  });

  it("any other error is not swallowed here (the item runner turns it into an error result)", async () => {
    await expect(
      runItems({
        items,
        finished: new Map(),
        concurrency: 1,
        run: async () => {
          throw new Error("bug");
        },
        record: () => {},
      }),
    ).rejects.toThrow("bug");
  });
});

describe("messages and exit code", () => {
  it("a spent quota exits with code 3, which is not a failure", () => {
    expect(EXIT_QUOTA).toBe(3);
  });

  it("tells how far it got and when to run again", () => {
    const retryAt = new Date("2026-12-13T08:00:00Z");
    expect(quotaStopMessage(12, 80, retryAt)).toBe(
      `Daily free quota used after 12 of 80 items. Run again after ${retryAt.toLocaleString()} with --resume.`,
    );
  });

  it("the start message names the tier and about 3 Flash-Lite calls per item", () => {
    const free = startMessage(80, "full", "free");
    expect(free).toContain("free tier");
    expect(free).toContain("3 Flash-Lite calls per item");
    expect(free).toContain("about 240");
    expect(startMessage(80, "full", "paid")).toContain("paid tier");
  });

  it("the free tier estimate prices the answer as Flash-Lite, so it is cheaper", () => {
    expect(estimateRunCostUsd(80, "free")).toBeLessThan(estimateRunCostUsd(80, "paid"));
    expect(estimateRunCostUsd(80)).toBe(estimateRunCostUsd(80, "paid"));
  });
});

describe("readEnv", () => {
  const base = { DATABASE_URL_RUNTIME: "postgres://x", AI_PROVIDER: "fake" };
  it("GEMINI_TIER is paid unless free; anything else is refused", () => {
    expect(readEnv(base).GEMINI_TIER).toBe("paid");
    expect(readEnv({ ...base, GEMINI_TIER: "free" }).GEMINI_TIER).toBe("free");
    expect(() => readEnv({ ...base, GEMINI_TIER: "gold" })).toThrow(/GEMINI_TIER/);
  });
});

describe("per-item cost", () => {
  const tick = () => new Promise((r) => setTimeout(r, 1));
  it("charges each item only for its own calls, even when items overlap", async () => {
    const work = (id: string, usd: number[]) =>
      withItemCost(async () => {
        for (const u of usd) {
          await tick();
          chargeItem(u);
        }
        return result(id);
      });
    const [a, b] = await Promise.all([work("a", [0.1, 0.2]), work("b", [0.05, 0.05, 0.05])]);
    expect(a.costUsd).toBeCloseTo(0.3);
    expect(b.costUsd).toBeCloseTo(0.15);
  });

  it("ignores a charge outside any item (ingestion)", async () => {
    chargeItem(5);
    const r = await withItemCost(async () => result("c"));
    expect(r.costUsd).toBe(0);
  });

  it("sums the items' costs across sessions, counting older results without a cost as 0", () => {
    expect(
      itemsCostUsd([{ ...result("a"), costUsd: 0.25 }, result("b"), { ...result("c"), costUsd: 0.5 }]),
    ).toBeCloseTo(0.75);
  });
});
