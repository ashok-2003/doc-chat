import { decideNewVersion, withUser } from "@doc-chat/db";
import { RAG } from "@doc-chat/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ingestVersion } from "../src/ingest.js";
import { sweepStuckIngests } from "../src/sweeper.js";
import { makeDeps, makePdf, newUser, readFixture, startEnv, upload, version, type Env } from "./helpers.js";

let env: Env;
beforeAll(async () => {
  env = await startEnv();
});
afterAll(async () => {
  await env.stop();
});

type PageSpec = { heading: string; body: string[] };

/** Letters only: digits are normalized away in page hashes and would let a header remover see repeated lines. */
const word = (n: number): string => {
  let s = "";
  for (let i = 0; i < 4; i++, n = Math.floor(n / 26)) s = String.fromCharCode(97 + (n % 26)) + s;
  return s;
};
const marker = (i: number): string => `Section ${word(i * 16 + 1000)}`;

/** A page of about 300 tokens with its own words, so each page is one chunk and one page hash. */
const clause = (i: number): PageSpec => ({
  heading: `Clause ${word(i)}`,
  body: Array.from(
    { length: 16 },
    (_, k) => `Section ${word(i * 16 + k + 1000)}: the supplier shall deliver the goods and keep records.`,
  ),
});
const contract = (n: number, from = 0): PageSpec[] => Array.from({ length: n }, (_, i) => clause(from + i));

const pageNos = (userId: string, versionId: string) =>
  withUser(env.pool, userId, async (tx) => {
    const { rows } = await tx.client.query<{ page_start: number; content: string }>(
      `SELECT vc.page_start, cc.content FROM version_chunks vc
       JOIN chunk_contents cc ON cc.user_id = vc.user_id AND cc.hash = vc.content_hash
       WHERE vc.version_id = $1 ORDER BY vc.ordinal`,
      [versionId],
    );
    return rows;
  });

const parseCount = (userId: string) =>
  withUser(env.pool, userId, async (tx) => {
    const { rows } = await tx.client.query<{ n: number }>("SELECT count(*)::int AS n FROM page_parses");
    return rows[0]!.n;
  });

const decide = (userId: string, versionId: string, action: "replace" | "separate") =>
  withUser(env.pool, userId, (tx) => decideNewVersion(tx, env.enqueue, versionId, action));

describe("new version detection", () => {
  it("detects >= 60% page overlap and asks before spending anything", async () => {
    const u = await newUser(env);
    const { deps } = makeDeps(env);
    const v1 = await upload(env, u, { name: "contract.pdf", title: "Contract", bytes: await makePdf(contract(10)) });
    expect(await ingestVersion(deps, v1)).toBe("done");

    // 8 of 10 pages are the same; the file is a document of its own
    const edited = await makePdf([...contract(8), clause(900), clause(901)]);
    const v2 = await upload(env, u, { name: "contract-edited.pdf", bytes: edited });
    const spies = makeDeps(env);
    expect(await ingestVersion(spies.deps, v2)).toBe("needs_decision");
    expect(spies.spy.calls).toBe(0);
    expect(spies.readerSpy.pages).toEqual([]);
    expect(spies.spend.takeAiPages).not.toHaveBeenCalled();
    expect(spies.spend.reserve).not.toHaveBeenCalled();

    const row = await version(env, u, v2.versionId);
    expect(row?.status).toBe("needs_decision");
    expect(row?.stats).toMatchObject({ similarTo: { documentId: v1.documentId, title: "Contract", match: 0.8 } });
    // the live version still answers
    expect((await version(env, u, v1.versionId))?.status).toBe("ready");

    // a stale job for a version that waits for the user does nothing
    expect(await ingestVersion(spies.deps, v2)).toBe("gone");
    expect(spies.spy.calls).toBe(0);
  });

  it("below 60% is treated as a new document", async () => {
    const u = await newUser(env);
    const { deps } = makeDeps(env);
    const v1 = await upload(env, u, { name: "a.pdf", title: "Contract", bytes: await makePdf(contract(10)) });
    expect(await ingestVersion(deps, v1)).toBe("done");
    const v2 = await upload(env, u, {
      name: "b.pdf",
      bytes: await makePdf([...contract(5), ...Array.from({ length: 5 }, (_, i) => clause(500 + i))]),
    });
    expect(5 / 10).toBeLessThan(RAG.newVersionMatch);
    expect(await ingestVersion(deps, v2)).toBe("done");
    expect((await version(env, u, v2.versionId))?.status).toBe("ready");
  });

  it("a new version of an existing document is never compared", async () => {
    const u = await newUser(env);
    const { deps } = makeDeps(env);
    const v1 = await upload(env, u, { name: "a.pdf", title: "Contract", bytes: await makePdf(contract(6)) });
    expect(await ingestVersion(deps, v1)).toBe("done");
    const v2 = await upload(env, u, {
      name: "a2.pdf",
      documentId: v1.documentId,
      bytes: await makePdf([...contract(6), clause(977)]),
    });
    expect(await ingestVersion(deps, v2)).toBe("done");
  });

  it("the sweeper leaves a version that waits for the user alone", async () => {
    const u = await newUser(env);
    const { deps } = makeDeps(env);
    const v1 = await upload(env, u, { name: "a.pdf", title: "Contract", bytes: await makePdf(contract(6)) });
    await ingestVersion(deps, v1);
    const v2 = await upload(env, u, { name: "a-copy.pdf", bytes: await makePdf([...contract(6), clause(978)]) });
    expect(await ingestVersion(deps, v2)).toBe("needs_decision");
    await env.pool.query(
      "UPDATE pgboss.job SET completed_on = now() - interval '3 hours' WHERE data->>'versionId' = $1",
      [v2.versionId],
    );
    const now = () => new Date(Date.now() + 3 * 60 * 60 * 1000);
    expect(await sweepStuckIngests({ pool: env.pool, enqueue: env.enqueue }, now)).toBe(0);
    expect((await version(env, u, v2.versionId))?.status).toBe("needs_decision");
  });

  it("replace moves the version, and the switch is atomic", async () => {
    const u = await newUser(env);
    const { deps } = makeDeps(env);
    const v1 = await upload(env, u, { name: "a.pdf", title: "Contract", bytes: await makePdf(contract(6)) });
    expect(await ingestVersion(deps, v1)).toBe("done");
    const v2 = await upload(env, u, { name: "a-copy.pdf", bytes: await makePdf([...contract(6), clause(979)]) });
    expect(await ingestVersion(deps, v2)).toBe("needs_decision");

    await decide(u, v2.versionId, "replace");
    expect(await ingestVersion(deps, v2)).toBe("done");
    await withUser(env.pool, u, async (tx) => {
      const { rows } = await tx.client.query<{ id: string; active_version_id: string; title: string; n: number }>(
        `SELECT d.id, d.active_version_id, d.title, (SELECT count(*) FROM documents)::int AS n FROM documents d`,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: v1.documentId, active_version_id: v2.versionId, title: "Contract", n: 1 });
    });
    expect((await version(env, u, v1.versionId))?.status).toBe("superseded");
    const row = await version(env, u, v2.versionId);
    expect(row?.status).toBe("ready");
    expect(row?.stats.pagesReused).toBe(6);
    expect(row?.stats.similarTo).toBeUndefined();
  });

  it("separate keeps its own document and is not asked again", async () => {
    const u = await newUser(env);
    const { deps } = makeDeps(env);
    const v1 = await upload(env, u, { name: "a.pdf", title: "Contract", bytes: await makePdf(contract(6)) });
    await ingestVersion(deps, v1);
    const v2 = await upload(env, u, { name: "a-copy.pdf", bytes: await makePdf([...contract(6), clause(980)]) });
    expect(await ingestVersion(deps, v2)).toBe("needs_decision");
    await decide(u, v2.versionId, "separate");
    expect(await ingestVersion(deps, { ...v2, skipSimilarity: true })).toBe("done");
    await withUser(env.pool, u, async (tx) => {
      const { rows } = await tx.client.query("SELECT 1 FROM documents");
      expect(rows).toHaveLength(2);
    });
    expect((await version(env, u, v1.versionId))?.status).toBe("ready");
  });

  it("the sweeper re-sending a version the user kept separate does not hold it again", async () => {
    const u = await newUser(env);
    const { deps } = makeDeps(env);
    const v1 = await upload(env, u, { name: "a.pdf", title: "Contract", bytes: await makePdf(contract(6)) });
    await ingestVersion(deps, v1);
    const v2 = await upload(env, u, { name: "a-copy.pdf", bytes: await makePdf([...contract(6), clause(981)]) });
    expect(await ingestVersion(deps, v2)).toBe("needs_decision");
    await decide(u, v2.versionId, "separate");
    // a re-sent job carries no skipSimilarity
    expect(await ingestVersion(deps, { userId: u, versionId: v2.versionId })).toBe("done");
    expect((await version(env, u, v2.versionId))?.stats.decision).toBe("separate");
  });

  it("a retried job for a replaced version, or one already compared, is not held again", async () => {
    const u = await newUser(env);
    const { deps } = makeDeps(env);
    const v1 = await upload(env, u, { name: "a.pdf", title: "Contract", bytes: await makePdf(contract(6)) });
    await ingestVersion(deps, v1);
    const v2 = await upload(env, u, { name: "a-copy.pdf", bytes: await makePdf([...contract(6), clause(982)]) });
    await ingestVersion(deps, v2);
    await decide(u, v2.versionId, "replace");
    // a crash before the work: the version is back in "reading" and the same job runs again
    await withUser(env.pool, u, (tx) =>
      tx.client.query("UPDATE document_versions SET status = 'reading' WHERE id = $1", [v2.versionId]),
    );
    expect(await ingestVersion(deps, v2)).toBe("done");

    // a version that was not similar passes the check once; a retry does not compare again
    const other = await upload(env, u, { name: "o.pdf", bytes: await makePdf(contract(4, 700)) });
    expect(await ingestVersion(deps, other)).toBe("done");
    expect((await version(env, u, other.versionId))?.stats.similarityChecked).toBe(true);
    const twin = await upload(env, u, { name: "t.pdf", bytes: await makePdf(contract(4, 800)) });
    await withUser(env.pool, u, (tx) =>
      tx.client.query(
        "UPDATE document_versions SET status = 'reading', stats = stats || '{\"similarityChecked\": true}' WHERE id = $1",
        [twin.versionId],
      ),
    );
    // its pages now equal another document's, yet it was already checked
    await withUser(env.pool, u, (tx) =>
      tx.client.query(
        "UPDATE document_versions SET file_key = (SELECT file_key FROM document_versions WHERE id = $1) WHERE id = $2",
        [other.versionId, twin.versionId],
      ),
    );
    expect(await ingestVersion(deps, twin)).toBe("done");
  });

  it("the README example holds: one inserted page and an edited clause re-read one page and re-embed a handful of chunks", async () => {
    const u = await newUser(env);
    const { deps } = makeDeps(env);
    // 299 pages, so that the edited file (one page longer) stays within the 300-page limit
    const original = contract(299);
    const v1 = await upload(env, u, { name: "contract.pdf", title: "Contract", bytes: await makePdf(original) });
    expect(await ingestVersion(deps, v1)).toBe("done");
    expect(await parseCount(u)).toBe(299);
    const first = await pageNos(u, v1.versionId);
    expect(first).toHaveLength(299);

    // a new page after p.40 holds the edited clause 14.2; every later page moves down by one
    const inserted: PageSpec = {
      heading: "Clause fourteen point two",
      body: Array.from(
        { length: 16 },
        (_, k) => `Termination on ${word(k + 5000)} days notice is allowed for either party.`,
      ),
    };
    const edited = [...original.slice(0, 40), inserted, ...original.slice(40)];
    expect(edited).toHaveLength(300);
    const v2 = await upload(env, u, { name: "contract-v2.pdf", bytes: await makePdf(edited) });

    const spies = makeDeps(env);
    expect(await ingestVersion(spies.deps, v2)).toBe("needs_decision");
    expect(spies.spy.calls).toBe(0);
    await decide(u, v2.versionId, "replace");
    expect(await ingestVersion(spies.deps, v2)).toBe("done");

    const row = await version(env, u, v2.versionId);
    expect(row?.stats.pagesTotal).toBe(300);
    expect(row?.stats.pagesReused).toBe(299);
    expect(row?.stats.chunksEmbedded).toBeLessThanOrEqual(12);
    expect(row?.stats.chunksEmbedded).toBeGreaterThan(0);
    expect(spies.readerSpy.pages).toEqual([]); // text-layer pages: no AI read
    // exactly one page parsed: the inserted one is the only parse the cache did not have
    expect(await parseCount(u)).toBe(300);

    // page numbers after p.40 moved down by one: Clause 41 was on page 41, now on page 42
    const second = await pageNos(u, v2.versionId);
    const pageOf = (rows: typeof second, n: number) => rows.find((r) => r.content.includes(marker(n - 1)))?.page_start;
    expect(pageOf(first, 40)).toBe(40);
    expect(pageOf(second, 40)).toBe(40);
    expect(pageOf(first, 41)).toBe(41);
    expect(pageOf(second, 41)).toBe(42);
    expect(pageOf(first, 299)).toBe(299);
    expect(pageOf(second, 299)).toBe(300);
    expect(second.find((r) => r.content.includes("Termination on"))?.page_start).toBe(41);
    expect((await version(env, u, v1.versionId))?.status).toBe("superseded");
  }, 120_000);

  it("a scanned file that matches is held before any AI read", async () => {
    const u = await newUser(env);
    const { deps } = makeDeps(env);
    const bytes = await readFixture("hard.pdf");
    const v1 = await upload(env, u, { name: "hard.pdf", title: "Hard", bytes });
    expect(await ingestVersion(deps, v1)).toBe("done");
    const spies = makeDeps(env);
    const copy = await upload(env, u, {
      name: "hard2.pdf",
      bytes: new Uint8Array([...bytes, ...Buffer.from("\n%x\n")]),
    });
    expect(await ingestVersion(spies.deps, copy)).toBe("needs_decision");
    expect(spies.readerSpy.pages).toEqual([]);
    expect(spies.spend.takeAiPages).not.toHaveBeenCalled();
  });
});
