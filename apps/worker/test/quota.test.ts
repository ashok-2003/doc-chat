// Free-tier mode in the ingest: a per-day quota pauses the version exactly like a spent reading budget, and the page
// reader's reservation is priced by the model the tier actually calls.
import { MAX_OUTPUT, MODELS, PRICES, QuotaExhaustedError, RateLimitedError, type SpendGuard } from "@doc-chat/ai";
import { READER_PROMPT } from "@doc-chat/rag";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ingestVersion, parserVersion, PARSER_VERSION } from "../src/ingest.js";
import { makeDeps, makeScanPdf, newUser, startEnv, textFile, upload, version, type Env } from "./helpers.js";

let env: Env;
beforeAll(async () => {
  env = await startEnv();
});
afterAll(async () => {
  await env.stop();
});

const letters = (n: number): string =>
  `${String.fromCharCode(97 + Math.floor(n / 26))}${String.fromCharCode(97 + (n % 26))}`;
const scanText = (pageNo: number): string =>
  `Clause ${letters(pageNo)} of the scanned agreement sets the fee for item ${letters(pageNo * 7)}.`;

const resumeJobs = async (versionId: string) =>
  (
    await env.pool.query<{ start_after: Date }>(
      "SELECT start_after FROM pgboss.job WHERE name = 'ingest' AND singleton_key = $1",
      [`resume:${versionId}`],
    )
  ).rows;

describe("a daily AI quota during ingest", () => {
  it("while reading pages pauses like a spent budget: partial, resumeAt = retryAt, one resume job, page refunded", async () => {
    const u = await newUser(env);
    const v = await upload(env, u, { name: "quota-scan.pdf", bytes: await makeScanPdf(12) });
    const retryAt = new Date("2030-03-02T08:00:00Z");
    let reads = 0;
    const first = makeDeps(env, {
      readPage: async ({ pageNo }) => {
        if (++reads > 5) throw new QuotaExhaustedError(retryAt);
        return scanText(pageNo);
      },
    });

    expect(await ingestVersion(first.deps, v)).toBe("paused");
    expect(reads).toBe(6); // no further page is tried once the quota is gone
    const paused = await version(env, u, v.versionId);
    expect(paused?.status).toBe("waiting_budget");
    expect(paused?.error).toBeNull();
    expect(paused?.stats.partial).toEqual({ searchablePages: 5, totalPages: 12 });
    expect(paused?.stats.resumeAt).toBe("2030-03-02T08:00:00.000Z");
    const jobs = await resumeJobs(v.versionId);
    expect(jobs.map((j) => j.start_after.toISOString())).toEqual(["2030-03-02T08:00:00.000Z"]);
    expect(first.spend.refundAiPages).toHaveBeenCalledTimes(1); // the page that was refused is given back

    const second = makeDeps(env, { readPage: async ({ pageNo }) => scanText(pageNo) });
    expect(await ingestVersion(second.deps, v)).toBe("done");
    expect(second.readerSpy.pages).toHaveLength(7); // the five read before come from the page cache
    expect((await version(env, u, v.versionId))?.status).toBe("ready");
    expect(await resumeJobs(v.versionId)).toHaveLength(1);
  });

  it("while embedding pauses the version too, with resumeAt = retryAt, then finishes on resume", async () => {
    const u = await newUser(env);
    const v = await upload(env, u, {
      name: "embed-quota.md",
      bytes: textFile("# Terms\n\nPayment is due in 30 days.\n"),
    });
    const retryAt = new Date("2030-04-02T08:00:00Z");
    const spy = makeDeps(env);
    const blocked = makeDeps(env);
    const real = blocked.deps.ai;
    blocked.deps.ai = (onUsage) => ({
      ...real(onUsage),
      embedder: {
        ...real(onUsage).embedder,
        embedDocuments: async () => {
          throw new QuotaExhaustedError(retryAt);
        },
      },
    });

    expect(await ingestVersion(blocked.deps, v)).toBe("paused");
    const row = await version(env, u, v.versionId);
    expect(row?.status).toBe("waiting_budget");
    expect(row?.error).toBeNull();
    expect(row?.stats.resumeAt).toBe("2030-04-02T08:00:00.000Z");
    expect((await resumeJobs(v.versionId)).map((j) => j.start_after.toISOString())).toEqual([
      "2030-04-02T08:00:00.000Z",
    ]);
    // the reservation of the failed embed call is settled
    expect(blocked.spend.settle).toHaveBeenCalled();

    expect(await ingestVersion(spy.deps, v)).toBe("done");
    expect((await version(env, u, v.versionId))?.status).toBe("ready");
  });

  it("transient rate limits that run out are not a pause: the job throws, and the queue retries it", async () => {
    const u = await newUser(env);
    const v = await upload(env, u, { name: "slow.md", bytes: textFile("# Terms\n\nPayment is due in 30 days.\n") });
    const d = makeDeps(env);
    const real = d.deps.ai;
    d.deps.ai = (onUsage) => ({
      ...real(onUsage),
      embedder: {
        ...real(onUsage).embedder,
        embedDocuments: async () => {
          throw new RateLimitedError(30_000);
        },
      },
    });
    await expect(ingestVersion(d.deps, v)).rejects.toBeInstanceOf(RateLimitedError);
    expect((await version(env, u, v.versionId))?.status).not.toBe("waiting_budget");
  });
});

describe("free tier page reading", () => {
  const reservedFor = async (tier?: "free" | "paid") => {
    const u = await newUser(env);
    const v = await upload(env, u, { name: `tier-${tier ?? "default"}.pdf`, bytes: await makeScanPdf(1) });
    const reserve = vi.fn(async () => {});
    const d = makeDeps(env, {
      spend: { reserve } as Partial<SpendGuard>,
      readPage: async ({ pageNo }) => scanText(pageNo),
    });
    if (tier) d.deps.tier = tier;
    await ingestVersion(d.deps, v);
    return reserve.mock.calls.map((c) => (c as unknown as [string, number])[1]).find((usd) => usd > 0.001)!;
  };
  const expected = (model: typeof MODELS.flash | typeof MODELS.flashLite) => {
    // IMAGE_TOKENS (2,000) + the prompt and an empty text hint at 3 characters a token, plus the whole output allowance.
    const input = 2_000 + Math.ceil(READER_PROMPT.length / 3);
    return (input * PRICES[model].inPerM + MAX_OUTPUT.readPage * PRICES[model].outPerM) / 1_000_000;
  };

  it("reserves a page read at Flash-Lite prices in free mode", async () => {
    expect(await reservedFor("free")).toBeCloseTo(expected(MODELS.flashLite), 10);
  });

  it("reserves at Flash prices in paid mode and by default", async () => {
    expect(await reservedFor("paid")).toBeCloseTo(expected(MODELS.flash), 10);
    expect(await reservedFor()).toBeCloseTo(expected(MODELS.flash), 10);
  });

  it("the page cache is keyed by the reader's model: free mode does not reuse Flash's reads", () => {
    expect(PARSER_VERSION).toBe(`tl1+${MODELS.flash}+r1`);
    expect(parserVersion("paid")).toBe(PARSER_VERSION);
    expect(parserVersion("free")).toBe(`tl1+${MODELS.flashLite}+r1`);
  });
});
