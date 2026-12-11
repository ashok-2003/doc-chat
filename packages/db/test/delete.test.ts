// "When I delete something, I expect it to be gone" (R6, spec §9 and §11): rows, caches, citations and the answers
// built from the document.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import {
  activateVersion,
  createUpload,
  deleteDocument,
  getCorpusRev,
  MissingChunkContentError,
  schema,
  setVersionState,
  withUser,
  writeVersionChunks,
  type UserTx,
} from "../src/index.js";
import { createTestUser } from "../src/testing.js";
import { countRows, fakeIngest, fileInput, jobsFor, startLifecycle, type Lifecycle } from "./lifecycle.js";

const orphanChunkContents = async (tx: UserTx) =>
  (
    await tx.client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM chunk_contents cc
       WHERE NOT EXISTS (SELECT 1 FROM version_chunks vc WHERE vc.user_id = cc.user_id AND vc.content_hash = cc.hash)`,
    )
  ).rows[0]!.n;

const orphanPageParses = async (tx: UserTx) =>
  (
    await tx.client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM page_parses pp
       WHERE NOT EXISTS (SELECT 1 FROM version_pages vp WHERE vp.user_id = pp.user_id AND vp.page_hash = pp.page_hash)`,
    )
  ).rows[0]!.n;

/** A conversation with a question and an answer citing chunks of the given documents. */
async function seedAnswer(tx: UserTx, cited: { documentId: string; versionId: string }[]) {
  const conversationId = randomUUID();
  const questionId = randomUUID();
  const answerId = randomUUID();
  await tx.db.insert(schema.conversations).values({ id: conversationId, userId: tx.userId, title: "Fees" });
  await tx.db.insert(schema.messages).values([
    {
      id: questionId,
      conversationId,
      userId: tx.userId,
      role: "user",
      content: "What are the fees?",
      status: "complete",
    },
    {
      id: answerId,
      conversationId,
      userId: tx.userId,
      role: "assistant",
      content: "The fee is 5%.",
      status: "answered",
    },
  ]);
  await tx.db.insert(schema.citations).values(
    cited.map((c, i) => ({
      id: randomUUID(),
      messageId: answerId,
      userId: tx.userId,
      n: i + 1,
      documentId: c.documentId,
      versionId: c.versionId,
      contentHash: "shared",
      quote: "The fee is 5%.",
      pageStart: 1,
      pageEnd: 1,
      headingPath: ["Fees"],
    })),
  );
  return { questionId, answerId };
}

const message = async (tx: UserTx, id: string) =>
  (
    await tx.client.query<{ content: string | null; status: string }>(
      "SELECT content, status FROM messages WHERE id = $1",
      [id],
    )
  ).rows[0];

describe("document lifecycle: delete", () => {
  let life: Lifecycle;

  beforeAll(async () => {
    life = await startLifecycle();
  });

  afterAll(async () => {
    await life.stop();
  });

  /** A document with a superseded v1, an active v2 and a processing v3, plus a second document sharing content. */
  async function seedDocuments(u: string) {
    const run = <T>(fn: (tx: UserTx) => Promise<T>) => withUser(life.pool, u, fn);
    const inputs = [fileInput("Contract"), fileInput("Contract"), fileInput("Contract")];
    const v1 = await run((tx) => createUpload(tx, life.enqueue, inputs[0]!));
    const documentId = v1.documentId;
    await run((tx) => fakeIngest(tx, v1.versionId, { pages: ["page-1", "page-shared"], chunks: ["c-1", "shared"] }));
    await run((tx) => activateVersion(tx, life.enqueue, v1.versionId));
    const v2 = await run((tx) => createUpload(tx, life.enqueue, { ...inputs[1]!, documentId }));
    await run((tx) => fakeIngest(tx, v2.versionId, { pages: ["page-2", "page-shared"], chunks: ["c-2", "shared"] }));
    await run((tx) => activateVersion(tx, life.enqueue, v2.versionId));
    const v3 = await run((tx) => createUpload(tx, life.enqueue, { ...inputs[2]!, documentId }));
    await run((tx) => fakeIngest(tx, v3.versionId, { pages: ["page-3"], chunks: ["c-3"] }));

    const other = await run((tx) => createUpload(tx, life.enqueue, fileInput("Memo")));
    await run((tx) => fakeIngest(tx, other.versionId, { pages: ["page-shared"], chunks: ["shared", "memo"] }));
    await run((tx) => activateVersion(tx, life.enqueue, other.versionId));
    return {
      documentId,
      versionIds: [v1.versionId, v2.versionId, v3.versionId],
      fileKeys: inputs.map((input) => input.fileKey),
      other,
    };
  }

  it("delete leaves zero rows in every table", async () => {
    const u = await createTestUser(life.pool);
    const { documentId, versionIds, fileKeys, other } = await seedDocuments(u);
    const run = <T>(fn: (tx: UserTx) => Promise<T>) => withUser(life.pool, u, fn);
    await run((tx) => seedAnswer(tx, [{ documentId, versionId: versionIds[1]! }]));
    const revBefore = await run((tx) => getCorpusRev(tx));

    expect(await run((tx) => deleteDocument(tx, life.enqueue, documentId))).toBe(true);

    await run(async (tx) => {
      expect(await countRows(tx, "documents", { column: "id", values: [documentId] })).toBe(0);
      expect(await countRows(tx, "document_versions", { column: "document_id", values: [documentId] })).toBe(0);
      for (const t of ["version_pages", "version_chunks"]) {
        expect(await countRows(tx, t, { column: "version_id", values: versionIds })).toBe(0);
      }
      expect(await countRows(tx, "citations", { column: "document_id", values: [documentId] })).toBe(0);
      expect(await orphanChunkContents(tx)).toBe(0);
      expect(await orphanPageParses(tx)).toBe(0);
      // Content the other document still uses stays.
      const { rows } = await tx.client.query<{ hash: string }>("SELECT hash FROM chunk_contents ORDER BY 1");
      expect(rows.map((row) => row.hash)).toEqual(["memo", "shared"]);
      expect(await countRows(tx, "documents")).toBe(1);
      expect(await getCorpusRev(tx)).toBe(revBefore + 1);
    });
    expect(await jobsFor(life.boss, "purge-files", u)).toContainEqual({ userId: u, keys: fileKeys });
    // The other document is untouched.
    expect(
      await run((tx) => countRows(tx, "version_chunks", { column: "version_id", values: [other.versionId] })),
    ).toBe(2);
  });

  it("delete redacts answers that cited the document and keeps the questions", async () => {
    const u = await createTestUser(life.pool);
    const { documentId, versionIds, other } = await seedDocuments(u);
    const run = <T>(fn: (tx: UserTx) => Promise<T>) => withUser(life.pool, u, fn);
    const both = await run((tx) =>
      seedAnswer(tx, [
        { documentId, versionId: versionIds[0]! },
        { documentId: other.documentId, versionId: other.versionId },
      ]),
    );
    const otherOnly = await run((tx) => seedAnswer(tx, [{ documentId: other.documentId, versionId: other.versionId }]));

    await run((tx) => deleteDocument(tx, life.enqueue, documentId));

    await run(async (tx) => {
      expect(await message(tx, both.answerId)).toEqual({ content: null, status: "source_deleted" });
      expect(await countRows(tx, "citations", { column: "message_id", values: [both.answerId] })).toBe(0);
      expect(await message(tx, both.questionId)).toEqual({ content: "What are the fees?", status: "complete" });
      // An answer that cited only the other document is untouched.
      expect(await message(tx, otherOnly.answerId)).toEqual({ content: "The fee is 5%.", status: "answered" });
      expect(await countRows(tx, "citations", { column: "message_id", values: [otherOnly.answerId] })).toBe(1);
    });
  });

  it("setVersionState returns false for a deleted version", async () => {
    const u = await createTestUser(life.pool);
    const { documentId, versionId } = await withUser(life.pool, u, (tx) =>
      createUpload(tx, life.enqueue, fileInput("Contract")),
    );
    await withUser(life.pool, u, (tx) => deleteDocument(tx, life.enqueue, documentId));
    expect(await withUser(life.pool, u, (tx) => setVersionState(tx, versionId, { status: "reading" }))).toBe(false);
    expect(await withUser(life.pool, u, (tx) => setVersionState(tx, versionId, { stats: { pagesDone: 1 } }))).toBe(
      false,
    );
  });

  it("returns false for a missing document and another user's, and changes nothing", async () => {
    const u = await createTestUser(life.pool);
    const other = await createTestUser(life.pool);
    const theirs = await withUser(life.pool, other, (tx) => createUpload(tx, life.enqueue, fileInput("Theirs")));
    const revBefore = await withUser(life.pool, u, (tx) => getCorpusRev(tx));

    for (const documentId of [randomUUID(), theirs.documentId]) {
      expect(await withUser(life.pool, u, (tx) => deleteDocument(tx, life.enqueue, documentId))).toBe(false);
    }
    expect(await withUser(life.pool, u, (tx) => getCorpusRev(tx))).toBe(revBefore);
    expect(await jobsFor(life.boss, "purge-files", u)).toEqual([]);
    await withUser(life.pool, other, async (tx) => expect(await countRows(tx, "document_versions")).toBe(1));
  });
});

/** A promise and the function that resolves it. */
function gate<T = void>(): { promise: Promise<T>; open: (value: T) => void } {
  let open!: (value: T) => void;
  const promise = new Promise<T>((resolve) => (open = resolve));
  return { promise, open };
}

/** Waits until backend `pid` is blocked on a lock, or until `settled` settles (it never blocked). */
async function blockedOrSettled(pool: pg.Pool, pid: Promise<number>, settled: Promise<unknown>): Promise<void> {
  let done = false;
  settled.then(
    () => (done = true),
    () => (done = true),
  );
  const backend = await Promise.race([
    pid,
    settled.then(
      () => null,
      () => null,
    ),
  ]);
  while (!done && backend !== null) {
    const { rows } = await pool.query<{ wait: string | null }>(
      "SELECT wait_event_type AS wait FROM pg_stat_activity WHERE pid = $1",
      [backend],
    );
    if (rows[0]?.wait === "Lock") return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const backendPid = async (tx: UserTx) =>
  (await tx.client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;

// An ingest found chunk "x" cached (existingChunkHashes) and points its version at it; meanwhile a delete makes "x"
// unreferenced and garbage-collects it. The corpus lock decides the order: the chunk write either fails and is retried,
// or lands first and keeps "x". With or without the user's users_corpus row (the lock must not depend on it).
describe("document lifecycle: delete racing an ingest's chunk write", () => {
  let life: Lifecycle;
  const row = { ordinal: 0, contentHash: "x", pageStart: 1, pageEnd: 1, headingPath: [], confidence: "high" as const };

  beforeAll(async () => {
    life = await startLifecycle();
  });

  afterAll(async () => {
    await life.stop();
  });

  /** Document B's version is the only user of chunk "x"; version V (another document) is being ingested. */
  async function seed(corpusRow: "present" | "missing") {
    const u = await createTestUser(life.pool);
    const run = <T>(fn: (tx: UserTx) => Promise<T>) => withUser(life.pool, u, fn);
    const b = await run((tx) => createUpload(tx, life.enqueue, fileInput("B")));
    await run((tx) => fakeIngest(tx, b.versionId, { pages: ["page-b"], chunks: ["x"] }));
    await run((tx) => activateVersion(tx, life.enqueue, b.versionId));
    const v = await run((tx) => createUpload(tx, life.enqueue, fileInput("Pending")));
    if (corpusRow === "missing") await run((tx) => tx.client.query("DELETE FROM users_corpus"));
    return { u, run, documentB: b.documentId, versionV: v.versionId };
  }

  const state = (run: (fn: (tx: UserTx) => Promise<unknown>) => Promise<unknown>, versionV: string) =>
    run(async (tx) => ({
      x: await countRows(tx, "chunk_contents", { column: "hash", values: ["x"] }),
      vChunks: await countRows(tx, "version_chunks", { column: "version_id", values: [versionV] }),
    }));

  it.each(["present", "missing"] as const)(
    "a chunk write that waits for the collection fails with MissingChunkContentError (corpus row %s)",
    async (corpusRow) => {
      const { u, run, documentB, versionV } = await seed(corpusRow);

      const collected = gate();
      const release = gate();
      const deletion = withUser(life.pool, u, async (tx) => {
        await deleteDocument(tx, life.enqueue, documentB);
        collected.open();
        await release.promise; // Garbage collected, not committed: the corpus lock is held.
      });
      await Promise.race([collected.promise, deletion]);

      const pid = gate<number>();
      const write = withUser(life.pool, u, async (tx) => {
        pid.open(await backendPid(tx));
        await writeVersionChunks(tx, versionV, [row]);
      });
      await blockedOrSettled(life.pool, pid.promise, write);
      release.open();
      await deletion;

      await expect(write).rejects.toBeInstanceOf(MissingChunkContentError);
      expect(await state(run, versionV)).toEqual({ x: 0, vChunks: 0 });
    },
  );

  it.each(["present", "missing"] as const)(
    "a chunk write that commits first keeps its chunk from the collection (corpus row %s)",
    async (corpusRow) => {
      const { u, run, documentB, versionV } = await seed(corpusRow);

      const written = gate();
      const release = gate();
      const write = withUser(life.pool, u, async (tx) => {
        await writeVersionChunks(tx, versionV, [row]);
        written.open();
        await release.promise; // Written and checked, not committed: the corpus lock is held.
      });
      await Promise.race([written.promise, write]);

      const pid = gate<number>();
      const deletion = withUser(life.pool, u, async (tx) => {
        pid.open(await backendPid(tx));
        return deleteDocument(tx, life.enqueue, documentB);
      });
      await blockedOrSettled(life.pool, pid.promise, deletion);
      release.open();
      await write;

      expect(await deletion).toBe(true);
      expect(await state(run, versionV)).toEqual({ x: 1, vChunks: 1 });
    },
  );
});
