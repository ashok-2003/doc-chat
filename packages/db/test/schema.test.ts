// Checks the database roles and the parts of the schema written by hand in migrations (rls.sql).
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createPool, migrate, schema, withUser, type UserTx } from "../src/index.js";
import { createTestUser } from "../src/testing.js";
import { databaseError } from "./database-error.js";

describe("schema", () => {
  let migrator: pg.Pool;
  let runtime: pg.Pool;

  beforeAll(() => {
    migrator = createPool(inject("migratorUrl"), 2);
    runtime = createPool(inject("runtimeUrl"), 2);
  });

  afterAll(async () => {
    await runtime.end();
    await migrator.end();
  });

  it("app_runtime is not owner and has NOBYPASSRLS", async () => {
    const { rows: roles } = await migrator.query(
      `SELECT rolname, rolsuper, rolbypassrls, pg_has_role('app_runtime', 'app_migrator', 'MEMBER') AS runtime_is_migrator
       FROM pg_roles WHERE rolname IN ('app_runtime', 'app_migrator') ORDER BY rolname`,
    );
    expect(roles).toEqual([
      { rolname: "app_migrator", rolsuper: false, rolbypassrls: false, runtime_is_migrator: false },
      { rolname: "app_runtime", rolsuper: false, rolbypassrls: false, runtime_is_migrator: false },
    ]);
    const { rows: owners } = await migrator.query<{ owner: string }>(
      "SELECT DISTINCT tableowner AS owner FROM pg_tables WHERE schemaname IN ('public', 'pgboss')",
    );
    expect(owners).toEqual([{ owner: "app_migrator" }]);
  });

  it("migrate is safe to run again on an up-to-date database", async () => {
    await migrate(inject("migratorUrl"));
    const { rows } = await migrator.query<{ name: string }>("SELECT name FROM pgboss.queue ORDER BY name");
    expect(rows.map((row) => row.name)).toEqual(["ingest", "purge-files"]);
  });

  it("tsv uses english for en and simple for hi", async () => {
    const userId = await createTestUser(runtime);
    const chunk = (hash: string, lang: "en" | "hi", prefix: string, content: string) => ({
      userId,
      hash,
      embedModel: "test-embed",
      kind: "text" as const,
      lang,
      content,
      prefix,
      flagged: false,
      embedding: Array.from({ length: 1536 }, () => 0.5),
    });
    const tsv = await withUser(runtime, userId, async (tx) => {
      await tx.db
        .insert(schema.chunkContents)
        .values([
          chunk("en-chunk", "en", "Lease", "The contract was terminated."),
          chunk("hi-chunk", "hi", "पट्टा", "अनुबंध की समाप्ति terminated"),
        ]);
      const { rows } = await tx.client.query<{ lang: string; tsv: string }>(
        "SELECT lang, tsv::text AS tsv FROM chunk_contents ORDER BY lang",
      );
      return Object.fromEntries(rows.map((row) => [row.lang, row.tsv]));
    });
    expect(tsv.en).toContain("'termin'");
    expect(tsv.en).toContain("'leas'");
    expect(tsv.en).not.toContain("'terminated'");
    expect(tsv.hi).toContain("'समाप्ति'");
    expect(tsv.hi).toContain("'पट्टा'");
    expect(tsv.hi).toContain("'terminated'");
  });

  describe("documents and versions", () => {
    let userId: string;
    const insertDocument = (tx: UserTx, id: string, activeVersionId: string | null) =>
      tx.db.insert(schema.documents).values({ id, userId: tx.userId, title: "Contract", activeVersionId });
    const insertVersion = (tx: UserTx, documentId: string, versionNo: number, sha256: string) =>
      tx.db
        .insert(schema.documentVersions)
        .values({
          id: randomUUID(),
          documentId,
          userId: tx.userId,
          versionNo,
          fileKey: `users/${tx.userId}/docs/${documentId}/v${versionNo}`,
          fileName: "contract.pdf",
          sha256,
          mime: "application/pdf",
          bytes: 1024,
          status: "queued",
        })
        .returning({ id: schema.documentVersions.id });

    beforeAll(async () => {
      userId = await createTestUser(runtime);
    });

    it("documents.active_version_id is checked at commit, so a document can name a version inserted after it", async () => {
      const documentId = randomUUID();
      const versionId = randomUUID();
      await withUser(runtime, userId, async (tx) => {
        await insertDocument(tx, documentId, versionId);
        await tx.db.insert(schema.documentVersions).values({
          id: versionId,
          documentId,
          userId,
          versionNo: 1,
          fileKey: `users/${userId}/docs/${documentId}/v1`,
          fileName: "contract.pdf",
          sha256: "1".repeat(64),
          mime: "application/pdf",
          bytes: 1024,
          status: "queued",
        });
      });
      await expect(withUser(runtime, userId, (tx) => insertDocument(tx, randomUUID(), randomUUID()))).rejects.toThrow(
        /violates foreign key constraint/,
      );
    });

    it("a document's active version must be one of its own versions", async () => {
      const first = randomUUID();
      const second = randomUUID();
      let firstVersion = "";
      await withUser(runtime, userId, async (tx) => {
        await insertDocument(tx, first, null);
        await insertDocument(tx, second, null);
        const [version] = await insertVersion(tx, first, 1, "3".repeat(64));
        firstVersion = version!.id;
      });
      await expect(
        withUser(runtime, userId, (tx) =>
          tx.client.query("UPDATE documents SET active_version_id = $1 WHERE id = $2", [firstVersion, second]),
        ),
      ).rejects.toMatchObject({ code: "23503", constraint: "documents_active_version_fk" });
    });

    it("deleting a document's active version clears active_version_id and keeps the document", async () => {
      const documentId = randomUUID();
      await withUser(runtime, userId, async (tx) => {
        await insertDocument(tx, documentId, null);
        const [version] = await insertVersion(tx, documentId, 1, "4".repeat(64));
        await tx.client.query("UPDATE documents SET active_version_id = $1 WHERE id = $2", [version!.id, documentId]);
      });
      const active = await withUser(runtime, userId, async (tx) => {
        await tx.client.query("DELETE FROM document_versions WHERE document_id = $1", [documentId]);
        return (
          await tx.client.query<{ active: string | null }>(
            "SELECT active_version_id AS active FROM documents WHERE id = $1",
            [documentId],
          )
        ).rows;
      });
      expect(active).toEqual([{ active: null }]);
    });

    it("a file's sha256 is unique per user among versions that are not superseded", async () => {
      const sha256 = "2".repeat(64);
      const documentId = randomUUID();
      await withUser(runtime, userId, async (tx) => {
        await insertDocument(tx, documentId, null);
        await insertVersion(tx, documentId, 1, sha256);
      });
      await expect(
        withUser(runtime, userId, (tx) => databaseError(insertVersion(tx, documentId, 2, sha256))),
      ).rejects.toThrow(/duplicate key value violates unique constraint/);
      await withUser(runtime, userId, async (tx) => {
        await tx.client.query("UPDATE document_versions SET status = 'superseded' WHERE sha256 = $1", [sha256]);
        await insertVersion(tx, documentId, 2, sha256);
      });
      // Another user may hold the same file.
      const otherUser = await createTestUser(runtime);
      await withUser(runtime, otherUser, async (tx) => {
        const otherDocument = randomUUID();
        await insertDocument(tx, otherDocument, null);
        await insertVersion(tx, otherDocument, 1, sha256);
      });
    });
  });
});
