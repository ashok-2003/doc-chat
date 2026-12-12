// A hostile PDF must cost the worker neither time nor memory beyond its limits (spec §5): the parsing runs in a thread
// that is ended at a deadline or a crash, the version fails without a retry, and the other jobs go on.
import { inject, afterAll, beforeAll, describe, expect, it } from "vitest";
import { startWorker } from "../src/boss.js";
import { ingestVersion } from "../src/ingest.js";
import { DEFAULT_PDF_LIMITS } from "../src/pdf-isolate.js";
import {
  makeDeps,
  makePdf,
  makeScanPdf,
  newUser,
  readFixture,
  startEnv,
  upload,
  version,
  waitForStatus,
  type Env,
} from "./helpers.js";

let env: Env;
beforeAll(async () => {
  env = await startEnv();
  await env.pool.query("DELETE FROM pgboss.job WHERE name IN ('ingest', 'purge-files')");
});
afterAll(async () => {
  await env.stop();
});

const purgeJobs = async (userId: string) =>
  (await env.pool.query("SELECT 1 FROM pgboss.job WHERE name = 'purge-files' AND data->>'userId' = $1", [userId]))
    .rowCount;

describe("PDF isolation", () => {
  it("defaults: 120 s to read a document, 30 s per page render, a 512 MB heap", () => {
    expect(DEFAULT_PDF_LIMITS).toEqual({ extractMs: 120_000, renderMs: 30_000, heapMb: 512 });
  });

  it("a parser bomb is ended at the extraction deadline and fails the version without a retry; the event loop stays free", async () => {
    const u = await newUser(env);
    const v = await upload(env, u, { name: "bomb.pdf", bytes: await readFixture("parser-bomb.pdf") });
    const { deps } = makeDeps(env);
    deps.pdfLimits = { extractMs: 2_000, renderMs: 30_000, heapMb: 4_096 }; // a big heap: only the deadline can stop it
    let last = Date.now();
    let worstGap = 0;
    const ticker = setInterval(() => {
      worstGap = Math.max(worstGap, Date.now() - last);
      last = Date.now();
    }, 25);
    const started = Date.now();
    try {
      expect(await ingestVersion(deps, v)).toBe("failed");
    } finally {
      clearInterval(ticker);
    }
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(worstGap).toBeLessThan(1_000); // the main thread never waited for the parser
    const row = await version(env, u, v.versionId);
    expect(row?.status).toBe("failed");
    expect(row?.error).toBe("We couldn't process this file.");
    expect(await purgeJobs(u)).toBe(1);
  });

  it("a parser bomb that runs the thread out of memory fails the version too", async () => {
    const u = await newUser(env);
    const v = await upload(env, u, { name: "bomb.pdf", bytes: await readFixture("parser-bomb.pdf") });
    const { deps } = makeDeps(env);
    deps.pdfLimits = { extractMs: 90_000, renderMs: 30_000, heapMb: 128 };
    const started = Date.now();
    expect(await ingestVersion(deps, v)).toBe("failed");
    expect(Date.now() - started).toBeLessThan(60_000); // the heap cap ended it, not the deadline
    expect((await version(env, u, v.versionId))?.error).toBe("We couldn't process this file.");
  });

  it("a page render past its deadline fails the version", async () => {
    const u = await newUser(env);
    const v = await upload(env, u, { name: "scan.pdf", bytes: await makeScanPdf(2) });
    const { deps, readerSpy } = makeDeps(env);
    deps.pdfLimits = { extractMs: 60_000, renderMs: 1, heapMb: 512 };
    expect(await ingestVersion(deps, v)).toBe("failed");
    expect(readerSpy.pages).toEqual([]);
    expect((await version(env, u, v.versionId))?.error).toBe("We couldn't process this file.");
  });

  it("in one worker, the bomb fails once with no retry while a normal document completes", async () => {
    const { deps } = makeDeps(env);
    const worker = await startWorker({
      migratorUrl: inject("migratorUrl"),
      deps: {
        pool: env.pool,
        store: env.store,
        ai: deps.ai,
        spend: deps.spend,
        pdfLimits: { extractMs: 2_000, renderMs: 30_000, heapMb: 4_096 },
      },
      log: () => {},
    });
    try {
      const u = await newUser(env);
      const bomb = await upload(env, u, { name: "bomb.pdf", bytes: await readFixture("parser-bomb.pdf") });
      const normal = await upload(env, u, {
        name: "ok.pdf",
        bytes: await makePdf([{ heading: "Clause", body: ["The supplier delivers within thirty days of the order."] }]),
      });
      await waitForStatus(env, u, normal.versionId, "ready");
      await waitForStatus(env, u, bomb.versionId, "failed");
      const { rows } = await env.pool.query<{ state: string; retry_count: number }>(
        "SELECT state, retry_count FROM pgboss.job WHERE name = 'ingest' AND data->>'versionId' = $1",
        [bomb.versionId],
      );
      expect(rows).toEqual([{ state: "completed", retry_count: 0 }]);
    } finally {
      await worker.boss.stop({ graceful: false });
      await env.pool.query("DELETE FROM pgboss.job WHERE name IN ('ingest', 'purge-files')");
    }
  });
});
