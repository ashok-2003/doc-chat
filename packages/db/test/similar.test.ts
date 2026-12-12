// New-version detection by page hashes, moving a version into another document, version history, and the decision.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activateVersion,
  createUpload,
  decideNewVersion,
  getVersion,
  listVersions,
  moveVersionToDocument,
  NotFoundError,
  NotNeedingDecisionError,
  setVersionState,
  similarDocument,
  usageCounts,
  VersionInProgressError,
  withUser,
  writeVersionPages,
} from "../src/index.js";
import { createTestUser } from "../src/testing.js";
import { fileInput, jobsFor, startLifecycle, type Lifecycle } from "./lifecycle.js";

const jobsOf = async (life: Lifecycle, userId: string, versionId: string) =>
  (await jobsFor(life.boss, "ingest", userId)).filter((j) => j.versionId === versionId);

const hashes = (prefix: string, n: number, from = 0): string[] =>
  Array.from({ length: n }, (_, i) => `${prefix}-${from + i}`);

describe("similar documents and version moves", () => {
  let life: Lifecycle;
  beforeAll(async () => {
    life = await startLifecycle();
  });
  afterAll(async () => {
    await life.stop();
  });

  /** A document whose active version has these page hashes. */
  async function liveDocument(userId: string, title: string, pages: string[]) {
    return withUser(life.pool, userId, async (tx) => {
      const made = await createUpload(tx, life.enqueue, fileInput(title));
      await writeVersionPages(
        tx,
        made.versionId,
        pages.map((pageHash, i) => ({ pageNo: i + 1, pageHash })),
      );
      await activateVersion(tx, life.enqueue, made.versionId);
      return made;
    });
  }

  /** An uploaded version with its pages written. `failed`: parked as failed so many can exist (at most 2 may be processing). */
  async function newUpload(userId: string, title: string, pages: string[], failed = false) {
    return withUser(life.pool, userId, async (tx) => {
      const made = await createUpload(tx, life.enqueue, fileInput(title));
      if (failed) await setVersionState(tx, made.versionId, { status: "failed" });
      await writeVersionPages(
        tx,
        made.versionId,
        pages.map((pageHash, i) => ({ pageNo: i + 1, pageHash })),
      );
      return made;
    });
  }

  it("finds the document whose active version holds at least 60% of the pages, and none below", async () => {
    const u = await createTestUser(life.pool);
    const old = await liveDocument(u, "Contract", hashes("a", 10));
    const high = await newUpload(u, "Edited", [...hashes("a", 7), ...hashes("new", 3)], true); // 70%
    const low = await newUpload(u, "Other", [...hashes("a", 5), ...hashes("x", 5)], true); // 50%
    const edge = await newUpload(u, "Edge", [...hashes("a", 6), ...hashes("y", 4)], true); // 60%
    await withUser(life.pool, u, async (tx) => {
      expect(await similarDocument(tx, high.versionId)).toEqual({
        documentId: old.documentId,
        title: "Contract",
        match: 0.7,
      });
      expect(await similarDocument(tx, low.versionId)).toBeNull();
      expect((await similarDocument(tx, edge.versionId))?.match).toBe(0.6);
    });
  });

  it("compares only with other documents' active versions, and only this user's", async () => {
    const u = await createTestUser(life.pool);
    const v = await createTestUser(life.pool);
    await liveDocument(v, "Theirs", hashes("t", 5));
    const own = await liveDocument(u, "Mine", hashes("t", 5));
    const copy = await newUpload(u, "Copy", hashes("t", 5));
    await withUser(life.pool, u, async (tx) => {
      // the other user's identical pages are invisible; only u's own document matches
      expect((await similarDocument(tx, copy.versionId))?.documentId).toBe(own.documentId);
      // a version never matches its own document
      expect(await similarDocument(tx, own.versionId)).toBeNull();
    });
    // a document with no active version (still processing) is not a candidate
    const w = await createTestUser(life.pool);
    await newUpload(w, "Pending", hashes("p", 5));
    const same = await newUpload(w, "Same", hashes("p", 5));
    await withUser(life.pool, w, async (tx) => expect(await similarDocument(tx, same.versionId)).toBeNull());
  });

  it("moveVersionToDocument numbers the version, deletes the empty document and keeps quota use", async () => {
    const u = await createTestUser(life.pool);
    const old = await liveDocument(u, "Contract", hashes("a", 4));
    const incoming = await newUpload(u, "Contract edited", hashes("a", 4));
    const before = await withUser(life.pool, u, usageCounts);
    await withUser(life.pool, u, async (tx) => {
      await setVersionState(tx, incoming.versionId, { status: "needs_decision" });
      await moveVersionToDocument(tx, incoming.versionId, old.documentId);
    });
    await withUser(life.pool, u, async (tx) => {
      const moved = await getVersion(tx, incoming.versionId);
      expect(moved).toMatchObject({ documentId: old.documentId, versionNo: 2, title: "Contract" });
      const { rows } = await tx.client.query("SELECT 1 FROM documents WHERE id = $1", [incoming.documentId]);
      expect(rows).toHaveLength(0);
      const after = await usageCounts(tx);
      expect(after.bytes).toBe(before.bytes);
      expect(after.processing).toBe(before.processing);
      expect(after.documents).toBe(before.documents - 1);
      // its activation supersedes the old active version normally
      await activateVersion(tx, life.enqueue, incoming.versionId);
      expect((await getVersion(tx, old.versionId))?.status).toBe("superseded");
      expect((await getVersion(tx, incoming.versionId))?.isActive).toBe(true);
    });
  });

  it("moveVersionToDocument refuses a missing version or document, and a target still processing", async () => {
    const u = await createTestUser(life.pool);
    const old = await liveDocument(u, "Contract", hashes("a", 3));
    const incoming = await newUpload(u, "Edited", hashes("a", 3));
    await withUser(life.pool, u, async (tx) => {
      await expect(
        moveVersionToDocument(tx, incoming.versionId, "00000000-0000-4000-8000-000000000000"),
      ).rejects.toBeInstanceOf(NotFoundError);
    });
    await withUser(life.pool, u, async (tx) => {
      await expect(
        moveVersionToDocument(tx, "00000000-0000-4000-8000-000000000000", old.documentId),
      ).rejects.toBeInstanceOf(NotFoundError);
    });
    await withUser(life.pool, u, async (tx) => {
      await createUpload(tx, life.enqueue, fileInput("v2", { documentId: old.documentId }));
    });
    await withUser(life.pool, u, async (tx) => {
      await expect(moveVersionToDocument(tx, incoming.versionId, old.documentId)).rejects.toBeInstanceOf(
        VersionInProgressError,
      );
    });
  });

  it("listVersions returns a document's versions newest first, and null for a foreign document", async () => {
    const u = await createTestUser(life.pool);
    const other = await createTestUser(life.pool);
    const old = await liveDocument(u, "Contract", hashes("a", 3));
    const v2 = await withUser(life.pool, u, (tx) =>
      createUpload(tx, life.enqueue, fileInput("v2", { documentId: old.documentId })),
    );
    await withUser(life.pool, u, async (tx) => {
      const list = await listVersions(tx, old.documentId);
      expect(list?.map((v) => [v.versionNo, v.id])).toEqual([
        [2, v2.versionId],
        [1, old.versionId],
      ]);
    });
    await withUser(life.pool, other, async (tx) => expect(await listVersions(tx, old.documentId)).toBeNull());
  });

  it("decideNewVersion queues one job, and a second answer is refused", async () => {
    const u = await createTestUser(life.pool);
    const old = await liveDocument(u, "Contract", hashes("a", 4));
    const separate = await newUpload(u, "Sep", hashes("a", 4));
    const replace = await newUpload(u, "Rep", hashes("a", 4));
    for (const [made, action] of [
      [separate, "separate"],
      [replace, "replace"],
    ] as const) {
      await withUser(life.pool, u, (tx) =>
        setVersionState(tx, made.versionId, {
          status: "needs_decision",
          stats: { similarTo: { documentId: old.documentId, title: "Contract", match: 1 } },
        }),
      );
      const before = (await jobsOf(life, u, made.versionId)).length;
      await withUser(life.pool, u, (tx) => decideNewVersion(tx, life.enqueue, made.versionId, action));
      const jobs = await jobsOf(life, u, made.versionId);
      expect(jobs).toHaveLength(before + 1);
      expect(jobs.at(-1)).toMatchObject(action === "separate" ? { skipSimilarity: true } : {});
      await expect(
        withUser(life.pool, u, (tx) => decideNewVersion(tx, life.enqueue, made.versionId, action)),
      ).rejects.toBeInstanceOf(NotNeedingDecisionError);
      await withUser(life.pool, u, async (tx) => {
        const v = await getVersion(tx, made.versionId);
        expect(v?.status).toBe("queued");
        expect(v?.stats.similarTo).toBeUndefined();
      });
    }
  });
});
