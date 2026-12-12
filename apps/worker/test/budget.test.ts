// The reading budget (spec §8, §11): a big scan that outruns today's budget becomes searchable for the pages read so far,
// pauses until the budget resets and finishes by itself; a new version of an existing document never goes live half read.
import { BudgetExhaustedError, type SpendGuard } from "@doc-chat/ai";
import { withUser } from "@doc-chat/db";
import { LIMITS } from "@doc-chat/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ingestVersion } from "../src/ingest.js";
import { sweepStuckIngests } from "../src/sweeper.js";
import {
  makeDeps,
  makePdf,
  makeScanPdf,
  newUser,
  readFixture,
  startEnv,
  textFile,
  upload,
  version,
  type Env,
} from "./helpers.js";

let env: Env;
beforeAll(async () => {
  env = await startEnv();
});
afterAll(async () => {
  await env.stop();
});

const midnight = (d: Date): Date => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1));

/**
 * A spend guard with a clock of its own: each user has `LIMITS.user.aiPagesPerDay` pages a day; the reading pool lets
 * `poolPages` page reservations through a day (a page reservation is the only one above a tenth of a cent).
 */
function budget(clock: { now: Date }, o: { poolPages?: number; dailyPages?: number } = {}) {
  const day = () => clock.now.toISOString().slice(0, 10);
  const pages = new Map<string, number>();
  const reserved = new Map<string, number>();
  const spend: Partial<SpendGuard> = {
    takeAiPages: async (userId, wanted) => {
      const key = `${userId}:${day()}`;
      const used = pages.get(key) ?? 0;
      const granted = Math.min(wanted, (o.dailyPages ?? LIMITS.user.aiPagesPerDay) - used);
      pages.set(key, used + granted);
      return granted;
    },
    reserve: async (pool, usd) => {
      if (o.poolPages === undefined || usd < 0.001) return;
      const n = reserved.get(day()) ?? 0;
      if (n >= o.poolPages) throw new BudgetExhaustedError(pool, midnight(clock.now));
      reserved.set(day(), n + 1);
    },
  };
  return spend;
}

// Letters, not digits: a line that differs from page to page only in a number counts as a repeated header and is dropped.
const letters = (n: number): string =>
  `${String.fromCharCode(97 + Math.floor(n / 26))}${String.fromCharCode(97 + (n % 26))}`;
const scanText = (pageNo: number): string =>
  `Clause ${letters(pageNo)} of the scanned agreement sets the fee for item ${letters(pageNo * 7)}.`;

const resumeJobs = async (versionId: string) => {
  const { rows } = await env.pool.query<{ start_after: Date; state: string; singleton_key: string }>(
    "SELECT start_after, state, singleton_key FROM pgboss.job WHERE name = 'ingest' AND singleton_key = $1",
    [`resume:${versionId}`],
  );
  return rows;
};

const state = (userId: string, versionId: string, documentId: string) =>
  withUser(env.pool, userId, async (tx) => {
    const active = await tx.client.query<{ active_version_id: string | null }>(
      "SELECT active_version_id FROM documents WHERE id = $1",
      [documentId],
    );
    const chunks = await tx.client.query<{ n: number; last: number | null }>(
      "SELECT count(*)::int AS n, max(page_end) AS last FROM version_chunks WHERE version_id = $1",
      [versionId],
    );
    const pages = await tx.client.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM version_pages WHERE version_id = $1",
      [versionId],
    );
    return {
      active: active.rows[0]!.active_version_id,
      chunks: chunks.rows[0]!.n,
      lastPage: chunks.rows[0]!.last,
      pages: pages.rows[0]!.n,
    };
  });

describe("reading budget", () => {
  it("a 300-page scan with 180 pages of budget pauses, stays searchable for 180 pages and resumes", async () => {
    const u = await newUser(env);
    const v = await upload(env, u, { name: "big-scan.pdf", bytes: await makeScanPdf(300) });
    const clock = { now: new Date("2030-01-01T10:00:00Z") };
    const spend = budget(clock);
    await spend.takeAiPages!(u, 120); // already used 120 of today's 300 AI pages
    const first = makeDeps(env, { spend, readPage: async ({ pageNo }) => scanText(pageNo) });
    first.deps.now = () => clock.now;

    expect(await ingestVersion(first.deps, v)).toBe("paused");
    expect(first.readerSpy.pages).toHaveLength(180);
    const paused = await version(env, u, v.versionId);
    expect(paused?.status).toBe("waiting_budget");
    expect(paused?.stats.partial).toEqual({ searchablePages: 180, totalPages: 300 });
    expect(paused?.stats.resumeAt).toBe("2030-01-02T00:00:00.000Z");
    // searchable now: live as the document's active version, with text from the pages read and nothing later
    const during = await state(u, v.versionId, v.documentId);
    expect(during.active).toBe(v.versionId);
    expect(during.chunks).toBeGreaterThan(0);
    expect(during.lastPage).toBeLessThanOrEqual(180);
    // one resume job, for the next midnight
    const jobs = await resumeJobs(v.versionId);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.start_after.toISOString()).toBe("2030-01-02T00:00:00.000Z");

    clock.now = new Date("2030-01-02T00:00:05Z");
    const second = makeDeps(env, { spend, readPage: async ({ pageNo }) => scanText(pageNo) });
    second.deps.now = () => clock.now;
    expect(await ingestVersion(second.deps, v)).toBe("done");
    expect(second.readerSpy.pages).toHaveLength(120); // not 300: the first 180 come from the page cache
    const done = await version(env, u, v.versionId);
    expect(done?.status).toBe("ready");
    expect(done?.stats.partial).toBeUndefined();
    expect(done?.stats.resumeAt).toBeNull();
    expect(done?.stats.chunksReused).toBeGreaterThan(0); // chunks embedded before the pause are not embedded again
    const after = await state(u, v.versionId, v.documentId);
    expect(after.pages).toBe(300);
    expect(after.lastPage).toBe(300);
    expect(after.active).toBe(v.versionId);
    expect(await resumeJobs(v.versionId)).toHaveLength(1); // the resume job is not sent a second time
  });

  it("pauses again on later days, queuing one resume job each time, and finishes on the last", async () => {
    // 40 scan pages with 15 AI pages a day: reads 15, 15 and 10 over three days (the file limit is 300 pages, so the
    // daily quota is shrunk instead of growing the file).
    const u = await newUser(env);
    const v = await upload(env, u, { name: "three-days.pdf", bytes: await makeScanPdf(40) });
    const clock = { now: new Date("2030-07-01T08:00:00Z") };
    const spend = budget(clock, { dailyPages: 15 });
    const day = async () => {
      const d = makeDeps(env, { spend, readPage: async ({ pageNo }) => scanText(pageNo) });
      d.deps.now = () => clock.now;
      // the delivered resume job is active while it runs, as in the real queue
      await env.pool.query("UPDATE pgboss.job SET state = 'active' WHERE singleton_key = $1 AND state = 'created'", [
        `resume:${v.versionId}`,
      ]);
      const outcome = await ingestVersion(d.deps, v);
      await env.pool.query("UPDATE pgboss.job SET state = 'completed' WHERE singleton_key = $1 AND state = 'active'", [
        `resume:${v.versionId}`,
      ]);
      return { outcome, reads: d.readerSpy.pages.length };
    };
    const waiting = async () => (await resumeJobs(v.versionId)).filter((j) => j.state === "created");

    expect(await day()).toEqual({ outcome: "paused", reads: 15 });
    expect((await version(env, u, v.versionId))?.stats.partial).toEqual({ searchablePages: 15, totalPages: 40 });
    expect(await waiting()).toHaveLength(1);

    clock.now = new Date("2030-07-02T00:00:05Z"); // a resumed run of an already live partial version pauses again
    expect(await day()).toEqual({ outcome: "paused", reads: 15 });
    const second = await version(env, u, v.versionId);
    expect(second?.status).toBe("waiting_budget");
    expect(second?.stats.partial).toEqual({ searchablePages: 30, totalPages: 40 });
    expect(second?.stats.resumeAt).toBe("2030-07-03T00:00:00.000Z");
    expect((await state(u, v.versionId, v.documentId)).active).toBe(v.versionId);
    const queued = await waiting();
    expect(queued).toHaveLength(1);
    expect(queued[0]!.start_after.toISOString()).toBe("2030-07-03T00:00:00.000Z");

    clock.now = new Date("2030-07-03T00:00:05Z");
    expect(await day()).toEqual({ outcome: "done", reads: 10 });
    const done = await version(env, u, v.versionId);
    expect(done?.status).toBe("ready");
    expect(done?.stats.partial).toBeUndefined();
    expect((await state(u, v.versionId, v.documentId)).pages).toBe(40);
    expect(await waiting()).toHaveLength(0);
  });

  it("global pool exhausted mid-document pauses the same way", async () => {
    const u = await newUser(env);
    const v = await upload(env, u, { name: "scan-12.pdf", bytes: await makeScanPdf(12) });
    const clock = { now: new Date("2030-03-01T22:30:00Z") };
    const spend = budget(clock, { poolPages: 8 });
    const first = makeDeps(env, { spend, readPage: async ({ pageNo }) => scanText(pageNo) });
    first.deps.now = () => clock.now;

    expect(await ingestVersion(first.deps, v)).toBe("paused");
    expect(first.readerSpy.pages).toHaveLength(8);
    const paused = await version(env, u, v.versionId);
    expect(paused?.status).toBe("waiting_budget");
    expect(paused?.stats.partial).toEqual({ searchablePages: 8, totalPages: 12 });
    expect(paused?.stats.resumeAt).toBe("2030-03-02T00:00:00.000Z");
    expect((await resumeJobs(v.versionId))[0]!.start_after.toISOString()).toBe("2030-03-02T00:00:00.000Z");

    clock.now = new Date("2030-03-02T00:00:01Z");
    const second = makeDeps(env, { spend, readPage: async ({ pageNo }) => scanText(pageNo) });
    second.deps.now = () => clock.now;
    expect(await ingestVersion(second.deps, v)).toBe("done");
    expect(second.readerSpy.pages).toHaveLength(4);
    expect((await version(env, u, v.versionId))?.stats.partial).toBeUndefined();
  });

  it("a new version never goes live partially; the old one keeps answering", async () => {
    const u = await newUser(env);
    const v1 = await upload(env, u, {
      name: "terms.md",
      bytes: textFile("# Terms\n\nThe old version says payment is due in 30 days.\n"),
    });
    expect(await ingestVersion(makeDeps(env).deps, v1)).toBe("done");

    const v2 = await upload(env, u, { name: "terms-v2.pdf", bytes: await makeScanPdf(12), documentId: v1.documentId });
    const clock = { now: new Date("2030-05-01T09:00:00Z") };
    const spend = budget(clock, { poolPages: 8 });
    const first = makeDeps(env, { spend, readPage: async ({ pageNo }) => scanText(pageNo) });
    first.deps.now = () => clock.now;
    expect(await ingestVersion(first.deps, v2)).toBe("paused");

    const waiting = await version(env, u, v2.versionId);
    expect(waiting?.status).toBe("waiting_budget");
    expect(waiting?.stats.partial).toBeUndefined();
    expect(waiting?.stats.resumeAt).toBe("2030-05-02T00:00:00.000Z");
    expect((await state(u, v2.versionId, v2.documentId)).chunks).toBe(0);
    const old = await state(u, v1.versionId, v1.documentId);
    expect(old.active).toBe(v1.versionId);
    expect(old.chunks).toBeGreaterThan(0);
    expect((await version(env, u, v1.versionId))?.status).toBe("ready");
    expect(await resumeJobs(v2.versionId)).toHaveLength(1);

    clock.now = new Date("2030-05-02T00:00:01Z");
    const second = makeDeps(env, { spend, readPage: async ({ pageNo }) => scanText(pageNo) });
    second.deps.now = () => clock.now;
    expect(await ingestVersion(second.deps, v2)).toBe("done");
    expect((await state(u, v2.versionId, v2.documentId)).active).toBe(v2.versionId);
    expect((await version(env, u, v1.versionId))?.status).toBe("superseded");
    expect((await version(env, u, v2.versionId))?.status).toBe("ready");
  });

  it("an OCR'd scan (invisible-text pages) with an exhausted budget pauses and is reported as partly searchable", async () => {
    const u = await newUser(env);
    const v = await upload(env, u, { name: "ocr.pdf", bytes: await readFixture("scan-hidden-ocr.pdf") });
    const never = makeDeps(env, { spend: { takeAiPages: async () => 0 } });
    expect(await ingestVersion(never.deps, v)).toBe("paused");
    expect(never.readerSpy.pages).toEqual([]);
    const row = await version(env, u, v.versionId);
    expect(row?.status).toBe("waiting_budget");
    expect(row?.error).toBeNull();
    expect(row?.stats.unreadHiddenPages).toEqual([1]);
    expect(row?.stats.partial).toEqual({ searchablePages: 0, totalPages: 1 });
    expect(await resumeJobs(v.versionId)).toHaveLength(1);
    // the reading pool running out is handled the same way
    const w = await upload(env, await newUser(env), {
      name: "ocr2.pdf",
      bytes: await readFixture("scan-hidden-ocr.pdf"),
    });
    const dry = makeDeps(env, {
      spend: {
        reserve: async () => {
          throw new BudgetExhaustedError("reading", new Date("2030-01-01T00:00:00Z"));
        },
      },
    });
    expect(await ingestVersion(dry.deps, w)).toBe("paused");
    expect((await version(env, w.userId, w.versionId))?.status).toBe("waiting_budget");
    // and on the resume the page is read, and the file is done
    const resumed = makeDeps(env, { readPage: async () => "The invoice total is 120 rupees." });
    expect(await ingestVersion(resumed.deps, v)).toBe("done");
    expect((await version(env, u, v.versionId))?.stats.partial).toBeUndefined();
  });

  it("a hidden-text page refused on a new version of a document keeps the old version answering", async () => {
    const u = await newUser(env);
    const v1 = await upload(env, u, {
      name: "terms.md",
      bytes: textFile("# Terms\n\nThe old version says payment is due in 30 days.\n"),
    });
    expect(await ingestVersion(makeDeps(env).deps, v1)).toBe("done");
    const v2 = await upload(env, u, {
      name: "terms-v2.pdf",
      bytes: await readFixture("scan-hidden-ocr.pdf"),
      documentId: v1.documentId,
    });
    const never = makeDeps(env, { spend: { takeAiPages: async () => 0 } });
    expect(await ingestVersion(never.deps, v2)).toBe("paused");
    expect((await version(env, u, v2.versionId))?.stats.partial).toBeUndefined();
    expect((await state(u, v2.versionId, v2.documentId)).active).toBe(v1.versionId);
    expect((await version(env, u, v1.versionId))?.status).toBe("ready");
  });

  it("re-reads hidden-text pages it could not read when it resumes, and never caches them as empty", async () => {
    const { PDFDocument } = await import("@cantoo/pdf-lib");
    const merged = await PDFDocument.create({ updateMetadata: false });
    const sources = [
      await makePdf([
        {
          heading: "Cover",
          body: Array.from(
            { length: 8 },
            (_, i) => `Line ${letters(i)} of a plain page that has a real text layer to read.`,
          ),
        },
      ]),
      await readFixture("scan-hidden-ocr.pdf"),
      await readFixture("scan-plain.pdf"),
    ];
    for (const bytes of sources) {
      const doc = await PDFDocument.load(bytes);
      for (const page of await merged.copyPages(doc, [0])) merged.addPage(page);
    }
    const u = await newUser(env);
    const v = await upload(env, u, { name: "mixed.pdf", bytes: await merged.save() });
    const never = makeDeps(env, { spend: { takeAiPages: async () => 0 } });
    expect(await ingestVersion(never.deps, v)).toBe("paused");
    expect(never.readerSpy.pages).toEqual([]);
    const paused = await version(env, u, v.versionId);
    expect(paused?.stats.unreadHiddenPages).toEqual([2]);
    expect(paused?.stats.partial).toEqual({ searchablePages: 1, totalPages: 3 });

    const resumed = makeDeps(env);
    expect(await ingestVersion(resumed.deps, v)).toBe("done");
    expect(resumed.readerSpy.pages).toEqual([2, 3]);
    const done = await version(env, u, v.versionId);
    expect(done?.stats.unreadHiddenPages).toBeUndefined();
    expect(done?.stats.partial).toBeUndefined();
  });
});

describe("sweeper", () => {
  const endJob = (versionId: string, ago: string) =>
    env.pool.query(
      `UPDATE pgboss.job SET state = 'completed', completed_on = now() - $2::interval
       WHERE name = 'ingest' AND data->>'versionId' = $1`,
      [versionId, ago],
    );
  const liveJobs = async (versionId: string) =>
    (
      await env.pool.query(
        "SELECT 1 FROM pgboss.job WHERE name = 'ingest' AND data->>'versionId' = $1 AND state IN ('created', 'retry', 'active')",
        [versionId],
      )
    ).rowCount;

  it("re-sends ingest for a version stuck in a processing status with no live job, once", async () => {
    const u = await newUser(env);
    const v = await upload(env, u, { name: "stuck.md", bytes: textFile("# One\n\nAlpha beta gamma.\n") });
    await endJob(v.versionId, "2 hours"); // the job was lost: it ended long ago and the version never moved
    expect(await liveJobs(v.versionId)).toBe(0);
    await sweepStuckIngests(env);
    expect(await liveJobs(v.versionId)).toBe(1);
    await sweepStuckIngests(env); // a live job now: nothing more is sent
    expect(await liveJobs(v.versionId)).toBe(1);
  });

  it("leaves recent jobs, paused versions and finished versions alone", async () => {
    const recent = await upload(env, await newUser(env), {
      name: "recent.md",
      bytes: textFile("# R\n\nRecent text here.\n"),
    });
    await endJob(recent.versionId, "10 minutes");
    const u = await newUser(env);
    const paused = await upload(env, u, { name: "paused.md", bytes: textFile("# P\n\nPaused text here.\n") });
    await endJob(paused.versionId, "3 hours");
    await withUser(env.pool, u, (tx) =>
      tx.client.query("UPDATE document_versions SET status = 'waiting_budget' WHERE id = $1", [paused.versionId]),
    );
    const finished = await upload(env, await newUser(env), {
      name: "finished.md",
      bytes: textFile("# F\n\nFinished text here.\n"),
    });
    expect(await ingestVersion(makeDeps(env).deps, finished)).toBe("done");
    await endJob(finished.versionId, "3 hours");
    await sweepStuckIngests(env);
    for (const x of [recent, paused, finished]) expect(await liveJobs(x.versionId)).toBe(0);
  });

  it("re-sends a paused version whose resume job was lost, once its resumeAt has passed", async () => {
    const u = await newUser(env);
    const v = await upload(env, u, { name: "lost.pdf", bytes: await makeScanPdf(6) });
    await endJob(v.versionId, "3 hours"); // the upload's own job is over
    const clock = { now: new Date("2030-09-01T10:00:00Z") };
    const d = makeDeps(env, { spend: budget(clock, { dailyPages: 3 }) });
    d.deps.now = () => clock.now;
    expect(await ingestVersion(d.deps, v)).toBe("paused");
    await endJob(v.versionId, "3 hours");
    await env.pool.query("DELETE FROM pgboss.job WHERE singleton_key = $1", [`resume:${v.versionId}`]);
    await sweepStuckIngests(env, () => new Date("2030-09-01T12:00:00Z")); // before resumeAt: not due
    expect(await liveJobs(v.versionId)).toBe(0);
    const later = () => new Date("2030-09-02T01:00:00Z");
    await sweepStuckIngests(env, later);
    expect(await liveJobs(v.versionId)).toBe(1);
    await sweepStuckIngests(env, later); // a job is queued now: not sent again
    expect(await liveJobs(v.versionId)).toBe(1);
  });

  it("fails a version that was re-sent twice and is stuck again, and queues its file for purging", async () => {
    const u = await newUser(env);
    const v = await upload(env, u, { name: "poison.md", bytes: textFile("# One\n\nAlpha beta gamma.\n") });
    for (const sweep of [1, 2]) {
      await endJob(v.versionId, "2 hours");
      expect(await sweepStuckIngests(env)).toBe(1);
      expect((await version(env, u, v.versionId))?.stats.resends).toBe(sweep);
    }
    await endJob(v.versionId, "2 hours"); // the poison job died a third time
    expect(await sweepStuckIngests(env)).toBe(0); // nothing is sent this time
    expect(await liveJobs(v.versionId)).toBe(0);
    const failed = await version(env, u, v.versionId);
    expect(failed?.status).toBe("failed");
    expect(failed?.error).toBe("We couldn't process this file.");
    const purges = await env.pool.query(
      "SELECT data FROM pgboss.job WHERE name = 'purge-files' AND data->>'userId' = $1",
      [u],
    );
    expect(purges.rowCount).toBe(1);
  });

  it("a partly live version that keeps getting lost goes back to ready, keeping its pages and its file", async () => {
    const u = await newUser(env);
    const v = await upload(env, u, { name: "live.pdf", bytes: await makeScanPdf(6) });
    const clock = { now: new Date("2030-09-01T10:00:00Z") };
    const d = makeDeps(env, {
      spend: budget(clock, { dailyPages: 3 }),
      readPage: async ({ pageNo }) => scanText(pageNo),
    });
    d.deps.now = () => clock.now;
    expect(await ingestVersion(d.deps, v)).toBe("paused"); // live with 3 of 6 pages
    await env.pool.query("DELETE FROM pgboss.job WHERE singleton_key = $1", [`resume:${v.versionId}`]);
    await withUser(env.pool, u, (tx) =>
      tx.client.query("UPDATE document_versions SET stats = stats || '{\"resends\": 2}' WHERE id = $1", [v.versionId]),
    );
    await endJob(v.versionId, "3 hours");
    expect(await sweepStuckIngests(env, () => new Date("2030-09-02T01:00:00Z"))).toBe(0);
    const row = await version(env, u, v.versionId);
    expect(row?.status).toBe("ready");
    expect(row?.stats.partial).toEqual({ searchablePages: 3, totalPages: 6 });
    expect((await state(u, v.versionId, v.documentId)).active).toBe(v.versionId);
    const purges = await env.pool.query(
      "SELECT data FROM pgboss.job WHERE name = 'purge-files' AND data->>'userId' = $1",
      [u],
    );
    expect(purges.rowCount).toBe(0);
  });

  it("measures 'long ago' on the injected clock", async () => {
    const u = await newUser(env);
    const v = await upload(env, u, { name: "clock.md", bytes: textFile("# C\n\nClock text here.\n") });
    await endJob(v.versionId, "1 minute");
    await sweepStuckIngests(env);
    expect(await liveJobs(v.versionId)).toBe(0);
    await sweepStuckIngests(env, () => new Date(Date.now() + 2 * 60 * 60 * 1000));
    expect(await liveJobs(v.versionId)).toBe(1);
  });
});
