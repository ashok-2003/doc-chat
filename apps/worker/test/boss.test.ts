import { withUser } from "@doc-chat/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { inject } from "vitest";
import { startWorker } from "../src/boss.js";
import {
  makeDeps,
  newUser,
  readFixture,
  startEnv,
  textFile,
  upload,
  version,
  waitForStatus,
  type Env,
} from "./helpers.js";

let env: Env;
let worker: Awaited<ReturnType<typeof startWorker>>;

beforeAll(async () => {
  env = await startEnv();
  // Jobs other test files left in the shared database must not reach this worker.
  await env.pool.query("DELETE FROM pgboss.job WHERE name IN ('ingest', 'purge-files')");
  const { deps } = makeDeps(env);
  worker = await startWorker({
    migratorUrl: inject("migratorUrl"),
    deps: { pool: env.pool, store: env.store, ai: deps.ai, spend: deps.spend },
    log: () => {},
  });
});
afterAll(async () => {
  await worker.boss.stop({ graceful: false });
  await env.stop();
});

describe("worker queues", () => {
  it("ingests a queued upload and takes the queue settings from the worker", async () => {
    const u = await newUser(env);
    const v = await upload(env, u, { name: "q.md", bytes: textFile("# One\n\nAlpha beta gamma.\n") });
    await waitForStatus(env, u, v.versionId, "ready");
    const queue = await worker.boss.getQueue("ingest");
    expect(queue).toMatchObject({ retryLimit: 3, retryBackoff: true, expireInSeconds: 1800 });
  });

  it("schedules the stuck-ingest sweeper every 15 minutes", async () => {
    const schedules = await worker.boss.getSchedules();
    expect(schedules).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "sweep-ingest", cron: "*/15 * * * *" })]),
    );
  });

  it("keeps finished ingest jobs for 30 days, which the sweeper relies on", async () => {
    expect(await worker.boss.getQueue("ingest")).toMatchObject({ deleteAfterSeconds: 30 * 24 * 60 * 60 });
  });

  it("marks an encrypted PDF failed without a retry and purges its file", async () => {
    const u = await newUser(env);
    const v = await upload(env, u, { name: "e.pdf", bytes: await readFixture("encrypted.pdf") });
    await waitForStatus(env, u, v.versionId, "failed");
    expect((await version(env, u, v.versionId))?.error).toBe("This PDF is password-protected.");
    for (
      let i = 0;
      i < 300 &&
      env.store &&
      (await env.store.get(await fileKey(u, v.versionId)).then(
        () => true,
        () => false,
      ));
      i++
    )
      await new Promise((r) => setTimeout(r, 20));
    await expect(env.store.get(await fileKey(u, v.versionId))).rejects.toThrow();
  });
});

const fileKey = (userId: string, versionId: string): Promise<string> =>
  withUser(env.pool, userId, async (tx) => {
    const { rows } = await tx.client.query<{ file_key: string }>(
      "SELECT file_key FROM document_versions WHERE id = $1",
      [versionId],
    );
    return rows[0]!.file_key;
  });
