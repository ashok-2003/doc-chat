import { describe, expect, it } from "vitest";
import { createFakeProviders, createProviders, type AnswerJson, type Usage } from "../src/index.js";

const cos = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * (b[i] ?? 0), 0);
const norm = (a: number[]) => Math.sqrt(cos(a, a));
const never = () => new AbortController().signal;

const prompt = (s1: string) => ({
  system: "rules",
  user: `Rules.\n<<SOURCE S1 ab12cd34>>\n${s1}\n<<END S1 ab12cd34>>\n<<SOURCE S2 ab12cd34>>\nOther text.\n<<END S2 ab12cd34>>\nRules again.`,
});

async function collect(it: AsyncIterable<string>): Promise<string[]> {
  const out: string[] = [];
  for await (const s of it) out.push(s);
  return out;
}

describe("fake embedder", () => {
  it("fake embedder is deterministic and similar texts are closer", async () => {
    const e = createFakeProviders().embedder;
    const [a, b, c] = await e.embedDocuments(["late fee 500", "late fee is 500", "board meeting quorum"]);
    expect(cos(a!, b!)).toBeGreaterThan(cos(a!, c!));
    expect(a).toHaveLength(1536);
  });

  it("returns the same unit vector for the same text, also for Hindi and empty text", async () => {
    const e1 = createFakeProviders().embedder;
    const e2 = createFakeProviders().embedder;
    for (const text of ["late fee 500", "विलंब शुल्क ५०० रुपये", ""]) {
      const v = await e1.embedQuery(text);
      expect(v).toEqual(await e2.embedQuery(text));
      expect(norm(v)).toBeCloseTo(1, 9);
    }
  });
});

describe("fake reranker", () => {
  it("scores token overlap in 0-1, best first, at most topK", async () => {
    const r = createFakeProviders().reranker;
    const got = await r.rerank("late fee", ["board quorum", "late fee is 500", "the fee"], 2);
    expect(got.map((x) => x.index)).toEqual([1, 2]);
    expect(got[0]!.score).toBe(1);
    expect(got[1]!.score).toBe(0.5);
  });
});

describe("fake generator", () => {
  it("streams one claim quoting the first sentence of S1 in several small chunks", async () => {
    const g = createFakeProviders().generator;
    const chunks = await collect(
      g.streamAnswer(prompt("The late fee is ₹500 per month. It is due on day 5."), never()),
    );
    expect(chunks.length).toBeGreaterThan(5);
    const text = chunks.join("");
    const json = JSON.parse(text) as AnswerJson;
    expect(Object.keys(json)).toEqual(["claims", "status", "missing"]);
    expect(json).toEqual({
      claims: [
        {
          text: "The late fee is ₹500 per month.",
          citations: [{ source: "S1", quote: "The late fee is ₹500 per month." }],
        },
      ],
      status: "answered",
      missing: "",
    });
    expect(await g.answer(prompt("The late fee is ₹500 per month. It is due on day 5."), never())).toBe(text);
  });

  it("answers insufficient when the prompt has no S1 source", async () => {
    const json = JSON.parse(
      await createFakeProviders().generator.answer({ system: "", user: "no sources" }, never()),
    ) as AnswerJson;
    expect(json).toMatchObject({ claims: [], status: "insufficient" });
  });

  it("stops streaming when the signal aborts", async () => {
    const g = createFakeProviders().generator;
    const ac = new AbortController();
    const seen: string[] = [];
    const run = async () => {
      for await (const s of g.streamAnswer(prompt("A first sentence here."), ac.signal)) {
        seen.push(s);
        ac.abort();
      }
    };
    await expect(run()).rejects.toMatchObject({ name: "AbortError" });
    expect(seen).toHaveLength(1);
  });
});

describe("fake judge, rewriter, reader", () => {
  it("judge is always sufficient and the rewriter returns the question", async () => {
    const p = createFakeProviders();
    expect(await p.judge.sufficiency("q", "ctx")).toEqual({ sufficient: true, missing: "" });
    expect(await p.rewriter.standalone([{ role: "user", text: "earlier" }], "and 14.3?")).toBe("and 14.3?");
  });

  it("reader returns the text layer, or [illegible] for an empty page", async () => {
    const r = createFakeProviders().reader;
    expect(await r.readPage({ png: new Uint8Array(), textLayer: " Total 42 ", pageNo: 1, prompt: "read" })).toBe(
      "Total 42",
    );
    expect(await r.readPage({ png: new Uint8Array(), textLayer: "", pageNo: 2, prompt: "read" })).toBe("[illegible]");
  });
});

describe("scripted fakes and metering", () => {
  it("uses scripted outputs", async () => {
    const p = createFakeProviders({
      script: {
        answer: (q) => `{"claims":[],"status":"insufficient","missing":"${q.system}"}`,
        rerankScores: [0.1, 0.9],
        judge: { sufficient: false, missing: "dates" },
        rewrite: (q, history) => `${q} (${history.length})`,
      },
    });
    expect(await p.generator.answer({ system: "x", user: "" }, never())).toBe(
      '{"claims":[],"status":"insufficient","missing":"x"}',
    );
    expect((await collect(p.generator.streamAnswer({ system: "y", user: "" }, never()))).join("")).toContain(
      '"missing":"y"',
    );
    expect(await p.reranker.rerank("q", ["a", "b", "c"], 3)).toEqual([
      { index: 1, score: 0.9 },
      { index: 0, score: 0.1 },
      { index: 2, score: 0 },
    ]);
    expect(await p.judge.sufficiency("q", "c")).toEqual({ sufficient: false, missing: "dates" });
    expect(await p.rewriter.standalone([{ role: "user", text: "a" }], "q")).toBe("q (1)");
  });

  it("delays embeddings when scripted", async () => {
    const e = createFakeProviders({ script: { embedDelayMs: 60 } }).embedder;
    const t0 = performance.now();
    await e.embedQuery("x");
    expect(performance.now() - t0).toBeGreaterThanOrEqual(55);
  });

  it("reports one zero-cost usage per call", async () => {
    const usage: Usage[] = [];
    const p = createFakeProviders({ onUsage: (u) => void usage.push(u) });
    await p.embedder.embedDocuments(["a b", "c"]);
    await p.reranker.rerank("q", ["a"], 1);
    await p.reader.readPage({ png: new Uint8Array(), textLayer: "t", pageNo: 1, prompt: "p" });
    await collect(p.generator.streamAnswer(prompt("One. Two."), never()));
    await p.judge.sufficiency("q", "c");
    await p.rewriter.standalone([], "q");
    expect(usage.map((u) => u.kind)).toEqual(["embed", "rerank", "read_page", "answer", "judge", "rewrite"]);
    expect(usage.every((u) => u.costUsd === 0 && u.model.startsWith("fake-"))).toBe(true);
  });

  it("createProviders returns the fakes for AI_PROVIDER=fake", async () => {
    const usage: Usage[] = [];
    const p = createProviders({ AI_PROVIDER: "fake" }, (u) => void usage.push(u));
    expect(await p.embedder.embedQuery("x")).toHaveLength(1536);
    expect(usage).toHaveLength(1);
  });
});
