// Upload rules (spec §7: quotas, duplicates, one update at a time) and the version reads and writes around them.
import { randomUUID } from "node:crypto";
import { DocumentDtoSchema, LIMITS } from "@doc-chat/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activateVersion,
  createUpload,
  DuplicateError,
  getVersion,
  insertAiUsage,
  listDocuments,
  NotFoundError,
  QuotaError,
  schema,
  setVersionState,
  usageCounts,
  VersionInProgressError,
  withUser,
} from "../src/index.js";
import { createTestUser } from "../src/testing.js";
import { countRows, fileInput, jobsFor, sha, startLifecycle, type Lifecycle, type UploadInput } from "./lifecycle.js";

describe("document lifecycle: uploads", () => {
  let life: Lifecycle;
  const upload = (userId: string, input: UploadInput) =>
    withUser(life.pool, userId, (tx) => createUpload(tx, life.enqueue, input));
  const setStatus = (userId: string, versionId: string, status: "ready" | "failed") =>
    withUser(life.pool, userId, (tx) => setVersionState(tx, versionId, { status }));
  const activate = (userId: string, versionId: string) =>
    withUser(life.pool, userId, (tx) => activateVersion(tx, life.enqueue, versionId));

  beforeAll(async () => {
    life = await startLifecycle();
  });

  afterAll(async () => {
    await life.stop();
  });

  it("creates a queued first version and queues its ingest with ids only", async () => {
    const u = await createTestUser(life.pool);
    const input = fileInput("Contract", { bytes: 2048, pages: 12 });
    const created = await upload(u, input);

    expect(created.versionNo).toBe(1);
    const version = await withUser(life.pool, u, (tx) => getVersion(tx, created.versionId));
    expect(version).toMatchObject({
      id: created.versionId,
      documentId: created.documentId,
      title: "Contract",
      fileKey: input.fileKey,
      fileName: "Contract.pdf",
      mime: "application/pdf",
      bytes: 2048,
      pages: 12,
      versionNo: 1,
      status: "queued",
      error: null,
      stats: {},
      isActive: false,
    });
    expect(await jobsFor(life.boss, "ingest", u)).toEqual([{ userId: u, versionId: created.versionId }]);
  });

  it("refuses the 11th document, 100 MB total and a 3rd file processing", async () => {
    // Documents: the 11th new document is refused; a new version of an existing one still fits.
    const many = await createTestUser(life.pool);
    let first: { documentId: string; versionId: string } | undefined;
    for (let i = 0; i < LIMITS.user.maxDocuments; i++) {
      const created = await upload(many, fileInput(`Doc ${i}`));
      await setStatus(many, created.versionId, "ready");
      first ??= created;
    }
    await expect(upload(many, fileInput("One too many"))).rejects.toMatchObject({ code: "quota_documents" });
    await expect(upload(many, fileInput("One too many"))).rejects.toBeInstanceOf(QuotaError);
    await expect(upload(many, fileInput("Doc 0", { documentId: first!.documentId }))).resolves.toMatchObject({
      versionNo: 2,
    });

    // Storage: live versions count, up to and including the limit.
    const full = await createTestUser(life.pool);
    const big = await upload(full, fileInput("Big", { bytes: LIMITS.user.maxTotalBytes - 100 }));
    await setStatus(full, big.versionId, "ready");
    await expect(upload(full, fileInput("Over", { bytes: 101 }))).rejects.toMatchObject({ code: "quota_storage" });
    await expect(upload(full, fileInput("Exactly", { bytes: 100 }))).resolves.toMatchObject({ versionNo: 1 });

    // Processing: two files at a time.
    const busy = await createTestUser(life.pool);
    for (let i = 0; i < LIMITS.user.maxProcessing; i++) await upload(busy, fileInput(`Busy ${i}`));
    await expect(upload(busy, fileInput("Third"))).rejects.toMatchObject({ code: "too_many_processing" });
  });

  it("rejects an identical file with its title and version", async () => {
    const u = await createTestUser(life.pool);
    const v1sha = sha("contract v1");
    const v2sha = sha("contract v2");
    const v1 = await upload(u, fileInput("Contract", { sha256: v1sha }));
    await activate(u, v1.versionId);
    const v2 = await upload(u, fileInput("Contract", { documentId: v1.documentId, sha256: v2sha }));
    expect(v2.versionNo).toBe(2);

    const duplicate = upload(u, fileInput("Contract copy", { sha256: v2sha }));
    await expect(duplicate).rejects.toBeInstanceOf(DuplicateError);
    await expect(duplicate).rejects.toMatchObject({ code: "duplicate_file", title: "Contract", versionNo: 2 });
    await expect(duplicate).rejects.not.toHaveProperty("message", expect.stringContaining("Contract"));
    await expect(upload(u, fileInput("Contract copy", { sha256: v1sha }))).rejects.toMatchObject({ versionNo: 1 });

    // Once v2 replaces v1, v1's file may be uploaded again.
    await activate(u, v2.versionId);
    await expect(upload(u, fileInput("Old contract", { sha256: v1sha }))).resolves.toMatchObject({ versionNo: 1 });
    // Another user may hold the same file.
    await expect(upload(await createTestUser(life.pool), fileInput("Mine", { sha256: v2sha }))).resolves.toBeTruthy();
  });

  it("a file whose only version failed can be uploaded again", async () => {
    const u = await createTestUser(life.pool);
    const input = fileInput("Contract");
    const failed = await upload(u, input);
    await setStatus(u, failed.versionId, "failed");

    const again = await upload(u, { ...input, fileKey: "files/again" });
    expect(again).toMatchObject({ versionNo: 1 });
    expect(again.documentId).not.toBe(failed.documentId);
    expect(await withUser(life.pool, u, (tx) => getVersion(tx, again.versionId))).toMatchObject({
      status: "queued",
      fileKey: "files/again",
    });
    // The new copy is live again, so a third upload of the same file is a duplicate of it.
    await expect(upload(u, { ...input, fileKey: "files/third" })).rejects.toMatchObject({
      code: "duplicate_file",
      title: "Contract",
      versionNo: 1,
    });
  });

  it("failed versions do not count toward storage", async () => {
    const u = await createTestUser(life.pool);
    const big = await upload(u, fileInput("Big", { bytes: LIMITS.user.maxTotalBytes - 100 }));
    await setStatus(u, big.versionId, "failed");
    await expect(upload(u, fileInput("Next", { bytes: 1000 }))).resolves.toMatchObject({ versionNo: 1 });
  });

  it("two uploads of the same file at once create one version", async () => {
    const u = await createTestUser(life.pool);
    const input = fileInput("Twice");
    let second: Promise<unknown> | undefined;
    await withUser(life.pool, u, async (tx) => {
      await createUpload(tx, life.enqueue, input);
      // The second upload starts while the first is uncommitted: it must wait for it and then see the duplicate,
      // rather than pass its checks and fail on the unique index.
      second = upload(u, { ...input, fileKey: "files/other" });
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    await expect(second).rejects.toBeInstanceOf(DuplicateError);
    await withUser(life.pool, u, async (tx) => expect(await countRows(tx, "document_versions")).toBe(1));
  });

  it("rejects a new version while one is processing", async () => {
    const u = await createTestUser(life.pool);
    const v1 = await upload(u, fileInput("Contract"));
    const next = fileInput("Contract", { documentId: v1.documentId });
    await expect(upload(u, next)).rejects.toBeInstanceOf(VersionInProgressError);
    await expect(upload(u, next)).rejects.toMatchObject({ code: "version_in_progress" });

    await setStatus(u, v1.versionId, "failed");
    await expect(upload(u, next)).resolves.toMatchObject({ documentId: v1.documentId, versionNo: 2 });
  });

  it("refuses a new version of a document that is missing or another user's", async () => {
    const u = await createTestUser(life.pool);
    const other = await createTestUser(life.pool);
    const theirs = await upload(other, fileInput("Theirs"));
    await setStatus(other, theirs.versionId, "ready");

    for (const documentId of [randomUUID(), theirs.documentId]) {
      await expect(upload(u, fileInput("Contract", { documentId }))).rejects.toBeInstanceOf(NotFoundError);
    }
    await withUser(life.pool, other, async (tx) => expect(await countRows(tx, "document_versions")).toBe(1));
  });

  it("enqueues in the same transaction", async () => {
    const u = await createTestUser(life.pool);
    await expect(
      withUser(life.pool, u, async (tx) => {
        await createUpload(tx, life.enqueue, fileInput("Contract"));
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(await jobsFor(life.boss, "ingest", u)).toHaveLength(0);
    await withUser(life.pool, u, async (tx) => {
      expect(await countRows(tx, "document_versions")).toBe(0);
      expect(await countRows(tx, "documents")).toBe(0);
    });
  });
});

describe("document lifecycle: listing and version state", () => {
  let life: Lifecycle;

  beforeAll(async () => {
    life = await startLifecycle();
  });

  afterAll(async () => {
    await life.stop();
  });

  it("lists documents newest first with the active and latest versions", async () => {
    const u = await createTestUser(life.pool);
    const contract = await withUser(life.pool, u, (tx) =>
      createUpload(tx, life.enqueue, fileInput("Contract", { bytes: 100 })),
    );
    await withUser(life.pool, u, (tx) => activateVersion(tx, life.enqueue, contract.versionId));
    const v2 = await withUser(life.pool, u, (tx) =>
      createUpload(tx, life.enqueue, fileInput("Contract v2", { documentId: contract.documentId, bytes: 200 })),
    );
    const memo = await withUser(life.pool, u, (tx) => createUpload(tx, life.enqueue, fileInput("Memo")));

    const documents = await withUser(life.pool, u, (tx) => listDocuments(tx));
    expect(documents.map((d) => DocumentDtoSchema.parse(d))).toEqual(documents);
    expect(documents.map((d) => d.id)).toEqual([memo.documentId, contract.documentId]);
    const [memoDto, contractDto] = documents;
    expect(memoDto).toMatchObject({ title: "Memo", active: null, latest: { id: memo.versionId }, versionCount: 1 });
    expect(contractDto).toMatchObject({
      title: "Contract",
      active: { id: contract.versionId, versionNo: 1, status: "ready", bytes: 100 },
      latest: { id: v2.versionId, versionNo: 2, status: "queued", bytes: 200, fileName: "Contract v2.pdf" },
      versionCount: 2,
    });
    expect(new Date(contractDto!.createdAt).toISOString()).toBe(contractDto!.createdAt);

    // Another user sees none of it.
    const other = await createTestUser(life.pool);
    expect(await withUser(life.pool, other, (tx) => listDocuments(tx))).toEqual([]);
  });

  it("getVersion returns null for a missing version and another user's version", async () => {
    const u = await createTestUser(life.pool);
    const other = await createTestUser(life.pool);
    const theirs = await withUser(life.pool, other, (tx) => createUpload(tx, life.enqueue, fileInput("Theirs")));
    for (const versionId of [randomUUID(), theirs.versionId]) {
      expect(await withUser(life.pool, u, (tx) => getVersion(tx, versionId))).toBeNull();
    }
  });

  it("setVersionState sets status and error and merges stats", async () => {
    const u = await createTestUser(life.pool);
    const { versionId } = await withUser(life.pool, u, (tx) => createUpload(tx, life.enqueue, fileInput("Contract")));
    const state = () => withUser(life.pool, u, (tx) => getVersion(tx, versionId));

    expect(
      await withUser(life.pool, u, (tx) =>
        setVersionState(tx, versionId, { status: "reading", stats: { pagesTotal: 3, pagesDone: 1 } }),
      ),
    ).toBe(true);
    await withUser(life.pool, u, (tx) => setVersionState(tx, versionId, { stats: { pagesDone: 3, pagesReused: 2 } }));
    expect(await state()).toMatchObject({
      status: "reading",
      error: null,
      stats: { pagesTotal: 3, pagesDone: 3, pagesReused: 2 },
    });

    await withUser(life.pool, u, (tx) => setVersionState(tx, versionId, { status: "failed", error: "Unreadable." }));
    expect(await state()).toMatchObject({ status: "failed", error: "Unreadable.", stats: { pagesDone: 3 } });
    await withUser(life.pool, u, (tx) => setVersionState(tx, versionId, { error: null }));
    expect(await state()).toMatchObject({ status: "failed", error: null });

    expect(await withUser(life.pool, u, (tx) => setVersionState(tx, randomUUID(), { status: "ready" }))).toBe(false);
    expect(await withUser(life.pool, u, (tx) => setVersionState(tx, randomUUID(), {}))).toBe(false);
    expect(await withUser(life.pool, u, (tx) => setVersionState(tx, versionId, {}))).toBe(true);
  });

  it("setVersionState removes the stats keys named in clearStats after merging", async () => {
    const u = await createTestUser(life.pool);
    const { versionId } = await withUser(life.pool, u, (tx) => createUpload(tx, life.enqueue, fileInput("Cleared")));
    const set = (s: Parameters<typeof setVersionState>[2]) =>
      withUser(life.pool, u, (tx) => setVersionState(tx, versionId, s));
    await set({ stats: { pagesTotal: 3, partial: { searchablePages: 1, totalPages: 3 } } });
    await set({ stats: { pagesDone: 2 }, clearStats: ["partial", "unreadHiddenPages"] });
    const { stats } = (await withUser(life.pool, u, (tx) => getVersion(tx, versionId)))!;
    expect(stats).toEqual({ pagesTotal: 3, pagesDone: 2 });
  });

  it("setVersionState with `from` changes nothing and returns false unless the status is one of them", async () => {
    const u = await createTestUser(life.pool);
    const { versionId } = await withUser(life.pool, u, (tx) => createUpload(tx, life.enqueue, fileInput("Guarded")));
    const state = () => withUser(life.pool, u, (tx) => getVersion(tx, versionId));
    const set = (s: Parameters<typeof setVersionState>[2]) =>
      withUser(life.pool, u, (tx) => setVersionState(tx, versionId, s));

    expect(await set({ status: "reading", from: ["queued", "reading"] })).toBe(true);
    await set({ status: "failed", error: "Unreadable." });
    expect(await set({ status: "indexing", stats: { pagesDone: 9 }, error: null, from: ["queued", "reading"] })).toBe(
      false,
    );
    expect(await state()).toMatchObject({ status: "failed", error: "Unreadable.", stats: {} });
    expect(await set({ stats: { pagesDone: 9 }, from: ["reading"] })).toBe(false);
    expect((await state())?.stats).toEqual({});
    expect(await set({ status: "queued", from: ["failed"] })).toBe(true);
  });

  it("usageCounts counts documents, live bytes and processing versions", async () => {
    const u = await createTestUser(life.pool);
    const counts = () => withUser(life.pool, u, (tx) => usageCounts(tx));
    expect(await counts()).toEqual({ documents: 0, bytes: 0, processing: 0 });

    const a = await withUser(life.pool, u, (tx) => createUpload(tx, life.enqueue, fileInput("A", { bytes: 1000 })));
    await withUser(life.pool, u, (tx) => createUpload(tx, life.enqueue, fileInput("B", { bytes: 20 })));
    expect(await counts()).toEqual({ documents: 2, bytes: 1020, processing: 2 });

    await withUser(life.pool, u, (tx) => activateVersion(tx, life.enqueue, a.versionId));
    const a2 = await withUser(life.pool, u, (tx) =>
      createUpload(tx, life.enqueue, fileInput("A", { documentId: a.documentId, bytes: 300 })),
    );
    expect(await counts()).toEqual({ documents: 2, bytes: 1320, processing: 2 });
    // The replaced version no longer counts.
    await withUser(life.pool, u, (tx) => activateVersion(tx, life.enqueue, a2.versionId));
    expect(await counts()).toEqual({ documents: 2, bytes: 320, processing: 1 });
  });

  it("usageCounts: a failed version's document still counts, its bytes do not", async () => {
    const u = await createTestUser(life.pool);
    const counts = () => withUser(life.pool, u, (tx) => usageCounts(tx));
    const a = await withUser(life.pool, u, (tx) => createUpload(tx, life.enqueue, fileInput("A", { bytes: 1000 })));
    await withUser(life.pool, u, (tx) => createUpload(tx, life.enqueue, fileInput("B", { bytes: 20 })));
    await withUser(life.pool, u, (tx) => setVersionState(tx, a.versionId, { status: "failed" }));
    expect(await counts()).toEqual({ documents: 2, bytes: 20, processing: 1 });
  });

  it("insertAiUsage records a row for the user", async () => {
    const u = await createTestUser(life.pool);
    await withUser(life.pool, u, (tx) =>
      insertAiUsage(tx, { kind: "embed", model: "test-embed", inputTokens: 120, outputTokens: 0, costUsd: 0.000123 }),
    );
    const rows = await withUser(life.pool, u, (tx) => tx.db.select().from(schema.aiUsage));
    expect(rows).toMatchObject([
      { userId: u, kind: "embed", model: "test-embed", inputTokens: 120, outputTokens: 0, costUsd: 0.000123 },
    ]);
  });
});
