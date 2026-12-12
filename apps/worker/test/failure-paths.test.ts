// Failure handling: what a failed job leaves behind (pg-boss output, files, quota) and what it must not touch.
import { withUser, deleteDocument } from "@doc-chat/db";
import { inject, afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { startWorker } from "../src/boss.js";
import { failVersion, ingestVersion } from "../src/ingest.js";
import { purgeFiles } from "../src/purge.js";
import { makeDeps, newUser, readFixture, startEnv, textFile, upload, version, type Env } from "./helpers.js";

let env: Env;
beforeAll(async () => {
  env = await startEnv();
});
afterAll(async () => {
  await env.stop();
});

const purgeJobs = async (userId: string) =>
  (await env.pool.query("SELECT data FROM pgboss.job WHERE name = 'purge-files' AND data->>'userId' = $1", [userId]))
    .rowCount;

const activeVersion = (userId: string, documentId: string) =>
  withUser(env.pool, userId, async (tx) => {
    const { rows } = await tx.client.query<{ active_version_id: string | null }>(
      "SELECT active_version_id FROM documents WHERE id = $1",
      [documentId],
    );
    return rows[0]?.active_version_id ?? null;
  });

describe("job output (pg-boss) holds no document text", () => {
  it("a database error carrying chunk text in its params is stored as its code only", async () => {
    await env.pool.query("DELETE FROM pgboss.job WHERE name IN ('ingest', 'purge-files')");
    const secret = "TOPSECRET-CLAUSE-TEXT";
    const failing = Object.assign(new Error(`Failed query: insert into chunk_contents ... params: ${secret}`), {
      name: "DrizzleQueryError",
      params: [secret],
      cause: Object.assign(new Error(`duplicate key ${secret}`), { code: "23505" }),
    });
    const { deps } = makeDeps(env, {
      spend: {
        reserve: vi.fn(async () => {
          throw failing;
        }),
      },
    });
    const worker = await startWorker({
      migratorUrl: inject("migratorUrl"),
      deps: { pool: env.pool, store: env.store, ai: deps.ai, spend: deps.spend },
      log: () => {},
    });
    try {
      const u = await newUser(env);
      const v = await upload(env, u, {
        name: "s.md",
        bytes: textFile(`# Terms\n\n${secret} applies to everything.\n`),
      });
      let output: unknown = null;
      for (let i = 0; i < 600 && !output; i++) {
        const { rows } = await env.pool.query<{ output: unknown }>(
          "SELECT output FROM pgboss.job WHERE name = 'ingest' AND data->>'versionId' = $1 AND output IS NOT NULL",
          [v.versionId],
        );
        output = rows[0]?.output ?? null;
        if (!output) await new Promise((r) => setTimeout(r, 50));
      }
      expect(output).not.toBeNull();
      expect(JSON.stringify(output)).not.toContain(secret);
      expect(JSON.stringify(output)).not.toContain("Failed query");
      expect(JSON.stringify(output)).toContain("23505"); // the code is what an operator needs
    } finally {
      await worker.boss.stop({ graceful: false });
      await env.pool.query("DELETE FROM pgboss.job WHERE name IN ('ingest', 'purge-files')");
    }
  });
});

describe("failVersion on a version that is already live", () => {
  it("sets it back to ready, keeps partial and never queues its file for purging", async () => {
    const u = await newUser(env);
    const v = await upload(env, u, { name: "hard.pdf", bytes: await readFixture("hard.pdf") });
    const takeAiPages = vi
      .fn(async () => 1)
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(0);
    const { deps } = makeDeps(env, { spend: { takeAiPages } });
    expect(await ingestVersion(deps, v)).toBe("paused");
    const before = await version(env, u, v.versionId);
    expect(before?.status).toBe("waiting_budget");
    expect(await activeVersion(u, v.documentId)).toBe(v.versionId); // live with the pages read so far

    expect(await failVersion(deps, v, "We couldn't process this file.")).toBe("failed");
    const after = await version(env, u, v.versionId);
    expect(after?.status).toBe("ready");
    expect(after?.stats.partial).toEqual(before?.stats.partial);
    expect(after?.stats.resumeAt).toBeNull();
    expect(await activeVersion(u, v.documentId)).toBe(v.versionId);
    expect(await purgeJobs(u)).toBe(0);
    await expect(env.store.get(await fileKeyOf(u, v.versionId))).resolves.toBeDefined();
  });

  it("still fails and purges a version that is not live", async () => {
    const u = await newUser(env);
    const v = await upload(env, u, { name: "n.md", bytes: textFile("# One\n\nAlpha.\n") });
    expect(await failVersion(makeDeps(env).deps, v, "We couldn't process this file.")).toBe("failed");
    expect((await version(env, u, v.versionId))?.status).toBe("failed");
    expect(await purgeJobs(u)).toBe(1);
  });
});

const fileKeyOf = (userId: string, versionId: string): Promise<string> =>
  withUser(env.pool, userId, async (tx) => {
    const { rows } = await tx.client.query<{ file_key: string }>(
      "SELECT file_key FROM document_versions WHERE id = $1",
      [versionId],
    );
    return rows[0]!.file_key;
  });

describe("purge job", () => {
  it("deletes keys under users/{userId}/ and refuses every other key", async () => {
    const userId = "11111111-1111-4111-8111-111111111111";
    const other = "22222222-2222-4222-8222-222222222222";
    const keys = {
      mine: `users/${userId}/files/a`,
      theirs: `users/${other}/files/b`,
      bare: "files/c",
      prefixOnly: `users/${userId}x/files/d`,
      traversal: `users/${userId}/../${other}/files/e`,
    };
    for (const k of Object.values(keys)) await env.store.put(k, textFile("x"), "text/plain");
    const result = await purgeFiles(env.store, { userId, keys: Object.values(keys) });
    expect(result).toEqual({ deleted: 1, refused: 4 });
    await expect(env.store.get(keys.mine)).rejects.toThrow();
    for (const k of [keys.theirs, keys.bare, keys.prefixOnly, keys.traversal])
      await expect(env.store.get(k)).resolves.toBeDefined();
  });
});

describe("AI page quota and deleted versions", () => {
  it("a failed AI page read gives the page back to the user's quota", async () => {
    const u = await newUser(env);
    const v = await upload(env, u, { name: "hard.pdf", bytes: await readFixture("hard.pdf") });
    const { deps, spend } = makeDeps(env, {
      readPage: async ({ pageNo, textLayer }) => {
        if (pageNo === 4) throw new Error("Gemini returned no text");
        return textLayer || "A scan.";
      },
    });
    expect(await ingestVersion(deps, v)).toBe("done");
    expect(vi.mocked(spend.refundAiPages)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(spend.refundAiPages)).toHaveBeenCalledWith(u, 1);
  });

  it("stops paid reads once the version is deleted", async () => {
    const u = await newUser(env);
    const v = await upload(env, u, { name: "hard.pdf", bytes: await readFixture("hard.pdf") });
    let deleted = false;
    const { deps, readerSpy } = makeDeps(env, {
      readPage: async ({ textLayer }) => {
        if (!deleted) {
          deleted = true;
          await withUser(env.pool, u, (tx) => deleteDocument(tx, env.enqueue, v.documentId));
        }
        return textLayer || "A scan.";
      },
    });
    expect(await ingestVersion(deps, v)).toBe("gone");
    expect(readerSpy.pages).toHaveLength(1); // hard.pdf has four more pages to read; none was paid for
    expect(vi.mocked(deps.spend.takeAiPages)).toHaveBeenCalledTimes(1);
  });
});
