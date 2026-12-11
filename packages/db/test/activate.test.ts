// The page and chunk caches an ingest writes, and the atomic version switch (spec §9, R3).
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activateVersion,
  createUpload,
  existingChunkHashes,
  getCorpusRev,
  getPageParses,
  getVersion,
  NotFoundError,
  putChunkContents,
  putPageParses,
  schema,
  setVersionState,
  StaleVersionError,
  withUser,
  writeVersionChunks,
  writeVersionPages,
  type UserTx,
} from "../src/index.js";
import { createTestUser } from "../src/testing.js";
import {
  chunkText,
  countRows,
  EMBED_MODEL,
  fakeIngest,
  fileInput,
  jobsFor,
  startLifecycle,
  vector,
  type Lifecycle,
} from "./lifecycle.js";

/** The chunk texts retrieval can reach for a document: only through its active_version_id. */
async function activeChunks(client: pg.ClientBase, documentId: string): Promise<string[]> {
  const { rows } = await client.query<{ content: string }>(
    `SELECT cc.content FROM documents d
     JOIN version_chunks vc ON vc.version_id = d.active_version_id
     JOIN chunk_contents cc ON cc.user_id = vc.user_id AND cc.hash = vc.content_hash AND cc.embed_model = $2
     WHERE d.id = $1 ORDER BY vc.ordinal`,
    [documentId, EMBED_MODEL],
  );
  return rows.map((row) => row.content);
}

const hashesOf = async (tx: UserTx, table: "chunk_contents" | "page_parses") => {
  const column = table === "chunk_contents" ? "hash" : "page_hash";
  const { rows } = await tx.client.query<{ hash: string }>(`SELECT ${column} AS hash FROM ${table} ORDER BY 1`);
  return rows.map((row) => row.hash);
};

/** chunk_contents fields for content no version uses. */
const unusedChunk = {
  embedModel: EMBED_MODEL,
  kind: "text" as const,
  lang: "en" as const,
  content: "Unused",
  prefix: "Contract",
  flagged: false,
  embedding: vector(2),
};

describe("document lifecycle: caches and version switch", () => {
  let life: Lifecycle;

  beforeAll(async () => {
    life = await startLifecycle();
  });

  afterAll(async () => {
    await life.stop();
  });

  it("page and chunk caches are per user, parser version and embedding model, and writes are idempotent", async () => {
    const u = await createTestUser(life.pool);
    const { versionId } = await withUser(life.pool, u, (tx) => createUpload(tx, life.enqueue, fileInput("Contract")));
    const page = (pageHash: string, markdown: string) => ({
      pageHash,
      parserVersion: "p1",
      markdown,
      confidence: "high" as const,
      source: "text_layer" as const,
    });
    const chunk = (hash: string, content: string, embedModel = EMBED_MODEL) => ({
      hash,
      embedModel,
      kind: "table" as const,
      lang: "hi" as const,
      content,
      prefix: "Contract › Fees",
      flagged: true,
      embedding: vector(1),
    });

    await withUser(life.pool, u, async (tx) => {
      await putPageParses(tx, [page("p-a", "First read"), page("p-b", "Page B")]);
      // On conflict the first parse stays.
      await putPageParses(tx, [page("p-a", "Second read"), { ...page("p-c", "Low"), confidence: "low", source: "ai" }]);
      await putPageParses(tx, []);
      await putChunkContents(tx, [chunk("c-a", "First"), chunk("c-b", "B"), chunk("c-a", "Other model", "other")]);
      await putChunkContents(tx, [chunk("c-a", "Second")]);
      await putChunkContents(tx, []);
    });

    await withUser(life.pool, u, async (tx) => {
      const parses = await getPageParses(tx, ["p-a", "p-c", "p-missing"], "p1");
      expect(Object.fromEntries(parses)).toEqual({
        "p-a": { markdown: "First read", confidence: "high", source: "text_layer" },
        "p-c": { markdown: "Low", confidence: "low", source: "ai" },
      });
      expect((await getPageParses(tx, ["p-a"], "p2")).size).toBe(0);
      expect((await getPageParses(tx, [], "p1")).size).toBe(0);

      expect(await existingChunkHashes(tx, ["c-a", "c-b", "c-missing"], EMBED_MODEL)).toEqual(new Set(["c-a", "c-b"]));
      expect(await existingChunkHashes(tx, ["c-a", "c-b"], "other")).toEqual(new Set(["c-a"]));
      expect(await existingChunkHashes(tx, [], EMBED_MODEL)).toEqual(new Set());
      // The row written first, with every field as given.
      const [stored] = await tx.db
        .select()
        .from(schema.chunkContents)
        .where(and(eq(schema.chunkContents.hash, "c-a"), eq(schema.chunkContents.embedModel, EMBED_MODEL)));
      expect(stored).toMatchObject({ content: "First", kind: "table", lang: "hi", flagged: true, userId: u });
      expect(stored!.embedding).toHaveLength(1536);
    });

    // Another user shares none of it.
    const other = await createTestUser(life.pool);
    await withUser(life.pool, other, async (tx) => {
      expect((await getPageParses(tx, ["p-a"], "p1")).size).toBe(0);
      expect((await existingChunkHashes(tx, ["c-a"], EMBED_MODEL)).size).toBe(0);
    });

    // Pages and chunks of a version are replaced, not added to.
    const rowsOf = (tx: UserTx) =>
      Promise.all([
        tx.client.query("SELECT page_no, page_hash FROM version_pages WHERE version_id = $1 ORDER BY 1", [versionId]),
        tx.client.query(
          "SELECT ordinal, content_hash, page_start, page_end, heading_path, confidence FROM version_chunks WHERE version_id = $1 ORDER BY 1",
          [versionId],
        ),
      ]).then(([pages, chunks]) => ({ pages: pages.rows, chunks: chunks.rows }));
    const chunkRows = [
      { ordinal: 0, contentHash: "c-a", pageStart: 1, pageEnd: 2, headingPath: ["Fees", "Table 1"], confidence: "low" },
      { ordinal: 1, contentHash: "c-b", pageStart: null, pageEnd: null, headingPath: [], confidence: "high" },
    ] as const;
    await withUser(life.pool, u, async (tx) => {
      await writeVersionPages(tx, versionId, [
        { pageNo: 1, pageHash: "p-a" },
        { pageNo: 2, pageHash: "p-b" },
        { pageNo: 3, pageHash: "p-c" },
      ]);
      await writeVersionPages(tx, versionId, [
        { pageNo: 1, pageHash: "p-b" },
        { pageNo: 2, pageHash: "p-a" },
      ]);
      await writeVersionChunks(
        tx,
        versionId,
        chunkRows.map((row) => ({ ...row, headingPath: [...row.headingPath] })),
      );
      await writeVersionChunks(
        tx,
        versionId,
        chunkRows.map((row) => ({ ...row, headingPath: [...row.headingPath] })),
      );
    });
    expect(await withUser(life.pool, u, rowsOf)).toEqual({
      pages: [
        { page_no: 1, page_hash: "p-b" },
        { page_no: 2, page_hash: "p-a" },
      ],
      chunks: [
        {
          ordinal: 0,
          content_hash: "c-a",
          page_start: 1,
          page_end: 2,
          heading_path: ["Fees", "Table 1"],
          confidence: "low",
        },
        { ordinal: 1, content_hash: "c-b", page_start: null, page_end: null, heading_path: [], confidence: "high" },
      ],
    });
  });

  it("writeVersionChunks refuses chunks whose content is not stored", async () => {
    const u = await createTestUser(life.pool);
    const { versionId } = await withUser(life.pool, u, (tx) => createUpload(tx, life.enqueue, fileInput("Contract")));
    const row = {
      ordinal: 0,
      contentHash: "never-stored",
      pageStart: 1,
      pageEnd: 1,
      headingPath: [],
      confidence: "high" as const,
    };
    await expect(withUser(life.pool, u, (tx) => writeVersionChunks(tx, versionId, [row]))).rejects.toThrow(
      /not stored/,
    );
    await withUser(life.pool, u, async (tx) => expect(await countRows(tx, "version_chunks")).toBe(0));
  });

  it("switches versions atomically", async () => {
    const u = await createTestUser(life.pool);
    const run = <T>(fn: (tx: UserTx) => Promise<T>) => withUser(life.pool, u, fn);

    const v1Input = fileInput("Contract");
    const v1 = await run((tx) => createUpload(tx, life.enqueue, v1Input));
    await run((tx) =>
      fakeIngest(tx, v1.versionId, { pages: ["page-shared", "page-v1"], chunks: ["shared", "v1-only"] }),
    );
    expect(await run((tx) => activateVersion(tx, life.enqueue, v1.versionId))).toEqual({ supersededVersionId: null });
    // A first activation replaces nothing, so there is no file to purge.
    expect(await jobsFor(life.boss, "purge-files", u)).toEqual([]);

    const v2 = await run((tx) => createUpload(tx, life.enqueue, fileInput("Contract", { documentId: v1.documentId })));
    await run((tx) =>
      fakeIngest(tx, v2.versionId, { pages: ["page-shared", "page-v2"], chunks: ["shared", "v2-only"] }),
    );
    // Another document's version that is still processing keeps the chunks and pages it has written.
    const pending = await run((tx) => createUpload(tx, life.enqueue, fileInput("Pending")));
    await run((tx) => fakeIngest(tx, pending.versionId, { pages: ["page-pending"], chunks: ["pending-only"] }));

    // v2's chunks are written but not active: a reader sees only v1.
    const v1Texts = [chunkText("shared"), chunkText("v1-only")];
    expect(await run((tx) => activeChunks(tx.client, v1.documentId))).toEqual(v1Texts);
    const revBefore = await run((tx) => getCorpusRev(tx));

    // A reader whose snapshot predates the switch keeps seeing v1 after it commits.
    const reader = await life.pool.connect();
    try {
      await reader.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      await reader.query("select set_config('app.user_id', $1, true)", [u]);
      expect(await activeChunks(reader, v1.documentId)).toEqual(v1Texts);

      const result = await run((tx) => activateVersion(tx, life.enqueue, v2.versionId));
      expect(result).toEqual({ supersededVersionId: v1.versionId });

      expect(await activeChunks(reader, v1.documentId)).toEqual(v1Texts);
      await reader.query("COMMIT");
    } finally {
      reader.release();
    }

    await run(async (tx) => {
      expect(await activeChunks(tx.client, v1.documentId)).toEqual([chunkText("shared"), chunkText("v2-only")]);
      expect(await getVersion(tx, v1.versionId)).toMatchObject({ status: "superseded", isActive: false });
      expect(await getVersion(tx, v2.versionId)).toMatchObject({ status: "ready", isActive: true });
      const { rows } = await tx.client.query<{ superseded: boolean }>(
        "SELECT superseded_at IS NOT NULL AS superseded FROM document_versions WHERE id = $1",
        [v1.versionId],
      );
      expect(rows).toEqual([{ superseded: true }]);
      expect(await countRows(tx, "version_chunks", { column: "version_id", values: [v1.versionId] })).toBe(0);
      expect(await countRows(tx, "version_pages", { column: "version_id", values: [v1.versionId] })).toBe(0);
      // Shared content stays, v1-only content goes; the pending version's content stays.
      expect(await hashesOf(tx, "chunk_contents")).toEqual(["pending-only", "shared", "v2-only"]);
      expect(await hashesOf(tx, "page_parses")).toEqual(["page-pending", "page-shared", "page-v2"]);
      expect(await getCorpusRev(tx)).toBe(revBefore + 1);
    });
    expect(await jobsFor(life.boss, "purge-files", u)).toEqual([{ userId: u, keys: [v1Input.fileKey] }]);
  });

  it("re-activating the active, ready version changes nothing: no rev bump, no garbage collection", async () => {
    const u = await createTestUser(life.pool);
    const run = <T>(fn: (tx: UserTx) => Promise<T>) => withUser(life.pool, u, fn);
    const v1 = await run((tx) => createUpload(tx, life.enqueue, fileInput("Contract")));
    await run((tx) => fakeIngest(tx, v1.versionId, { pages: ["page"], chunks: ["chunk"] }));
    await run((tx) => activateVersion(tx, life.enqueue, v1.versionId));
    // Content no version uses: a collection would remove it.
    await run((tx) => putChunkContents(tx, [{ ...unusedChunk, hash: "unused" }]));
    const rev = await run((tx) => getCorpusRev(tx));

    expect(await run((tx) => activateVersion(tx, life.enqueue, v1.versionId))).toEqual({ supersededVersionId: null });
    expect(await run((tx) => getVersion(tx, v1.versionId))).toMatchObject({ status: "ready", isActive: true });
    expect(await run((tx) => activeChunks(tx.client, v1.documentId))).toEqual([chunkText("chunk")]);
    expect(await run((tx) => getCorpusRev(tx))).toBe(rev);
    expect(await run((tx) => existingChunkHashes(tx, ["unused"], EMBED_MODEL))).toEqual(new Set(["unused"]));
    expect(await jobsFor(life.boss, "purge-files", u)).toEqual([]);
  });

  it("re-activating an active version that is not ready (a resumed partial ingest) makes it ready and bumps the rev", async () => {
    const u = await createTestUser(life.pool);
    const run = <T>(fn: (tx: UserTx) => Promise<T>) => withUser(life.pool, u, fn);
    const v1 = await run((tx) => createUpload(tx, life.enqueue, fileInput("Contract")));
    await run((tx) => fakeIngest(tx, v1.versionId, { pages: ["page-1"], chunks: ["part-1"] }));
    await run((tx) => activateVersion(tx, life.enqueue, v1.versionId));
    await run((tx) => setVersionState(tx, v1.versionId, { status: "waiting_budget" }));
    const rev = await run((tx) => getCorpusRev(tx));

    // Resumed: every page read now, so the version's chunks grow and it is activated again.
    await run((tx) => fakeIngest(tx, v1.versionId, { pages: ["page-1", "page-2"], chunks: ["part-1", "part-2"] }));
    expect(await run((tx) => activateVersion(tx, life.enqueue, v1.versionId))).toEqual({ supersededVersionId: null });
    expect(await run((tx) => getVersion(tx, v1.versionId))).toMatchObject({ status: "ready", isActive: true });
    expect(await run((tx) => activeChunks(tx.client, v1.documentId))).toEqual([
      chunkText("part-1"),
      chunkText("part-2"),
    ]);
    expect(await run((tx) => getCorpusRev(tx))).toBe(rev + 1);
    expect(await jobsFor(life.boss, "purge-files", u)).toEqual([]);
  });

  it("refuses to activate a missing or another user's version", async () => {
    const u = await createTestUser(life.pool);
    const other = await createTestUser(life.pool);
    const theirs = await withUser(life.pool, other, (tx) => createUpload(tx, life.enqueue, fileInput("Theirs")));

    for (const versionId of [randomUUID(), theirs.versionId]) {
      await expect(withUser(life.pool, u, (tx) => activateVersion(tx, life.enqueue, versionId))).rejects.toBeInstanceOf(
        NotFoundError,
      );
    }
    expect(await withUser(life.pool, other, (tx) => getVersion(tx, theirs.versionId))).toMatchObject({
      status: "queued",
      isActive: false,
    });
  });

  it("refuses to activate a superseded version", async () => {
    const u = await createTestUser(life.pool);
    const run = <T>(fn: (tx: UserTx) => Promise<T>) => withUser(life.pool, u, fn);
    const v1 = await run((tx) => createUpload(tx, life.enqueue, fileInput("Contract")));
    await run((tx) => activateVersion(tx, life.enqueue, v1.versionId));
    const v2 = await run((tx) => createUpload(tx, life.enqueue, fileInput("Contract", { documentId: v1.documentId })));
    await run((tx) => activateVersion(tx, life.enqueue, v2.versionId));
    const rev = await run((tx) => getCorpusRev(tx));

    await expect(run((tx) => activateVersion(tx, life.enqueue, v1.versionId))).rejects.toBeInstanceOf(
      StaleVersionError,
    );
    expect(await run((tx) => getVersion(tx, v1.versionId))).toMatchObject({ status: "superseded", isActive: false });
    expect(await run((tx) => getVersion(tx, v2.versionId))).toMatchObject({ status: "ready", isActive: true });
    expect(await run((tx) => getCorpusRev(tx))).toBe(rev);
  });

  it("refuses to activate a failed version, even after its file was uploaded again", async () => {
    const u = await createTestUser(life.pool);
    const run = <T>(fn: (tx: UserTx) => Promise<T>) => withUser(life.pool, u, fn);
    const input = fileInput("Contract");
    const failed = await run((tx) => createUpload(tx, life.enqueue, input));
    await run((tx) => setVersionState(tx, failed.versionId, { status: "failed" }));
    const again = await run((tx) => createUpload(tx, life.enqueue, { ...input, fileKey: "files/again" }));

    await expect(run((tx) => activateVersion(tx, life.enqueue, failed.versionId))).rejects.toBeInstanceOf(
      StaleVersionError,
    );
    expect(await run((tx) => getVersion(tx, failed.versionId))).toMatchObject({ status: "failed", isActive: false });
    expect(await run((tx) => getVersion(tx, again.versionId))).toMatchObject({ status: "queued" });
  });

  it("refuses to activate an older version over a newer active one", async () => {
    const u = await createTestUser(life.pool);
    const run = <T>(fn: (tx: UserTx) => Promise<T>) => withUser(life.pool, u, fn);
    const v1 = await run((tx) => createUpload(tx, life.enqueue, fileInput("Contract")));
    await run((tx) => setVersionState(tx, v1.versionId, { status: "failed" }));
    const v2 = await run((tx) => createUpload(tx, life.enqueue, fileInput("Contract", { documentId: v1.documentId })));
    await run((tx) => activateVersion(tx, life.enqueue, v2.versionId));
    // A stale job brings v1 back to a processing status and tries to activate it.
    await run((tx) => setVersionState(tx, v1.versionId, { status: "indexing" }));
    const rev = await run((tx) => getCorpusRev(tx));

    await expect(run((tx) => activateVersion(tx, life.enqueue, v1.versionId))).rejects.toBeInstanceOf(
      StaleVersionError,
    );
    expect(await run((tx) => getVersion(tx, v2.versionId))).toMatchObject({ status: "ready", isActive: true });
    expect(await run((tx) => getVersion(tx, v1.versionId))).toMatchObject({ status: "indexing", isActive: false });
    expect(await run((tx) => getCorpusRev(tx))).toBe(rev);
    expect(await jobsFor(life.boss, "purge-files", u)).toEqual([]);
  });

  it("getCorpusRev is 0 for a new user", async () => {
    const u = await createTestUser(life.pool);
    expect(await withUser(life.pool, u, (tx) => getCorpusRev(tx))).toBe(0);
  });
});
