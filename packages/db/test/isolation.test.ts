// Proves "my documents are private" (R2): for every public table, another user can't read, change, delete or insert
// a user's rows, and a connection with no user set sees nothing.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { PgBoss } from "pg-boss";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  createEnqueue,
  createPool,
  ensureUser,
  schema,
  TransactionAbortedError,
  withUser,
  type UserTx,
} from "../src/index.js";
import { createTestUser } from "../src/testing.js";
import { databaseError } from "./database-error.js";
import { crossUserProbes, fixtures, newParents } from "./fixtures.js";

const tables = Object.keys(fixtures);
const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;
const ownerColumn = (table: string): string => quote(table === "users" ? "id" : "user_id");

async function publicTables(migrator: pg.Pool): Promise<string[]> {
  const { rows } = await migrator.query<{ name: string }>(
    "SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' ORDER BY 1",
  );
  return rows.map((row) => row.name);
}

/** Foreign keys between public tables: name, the table they point at, and their own columns in key order. */
async function foreignKeys(migrator: pg.Pool): Promise<{ name: string; parent: string; columns: string[] }[]> {
  const { rows } = await migrator.query<{ name: string; parent: string; columns: string[] }>(
    `SELECT c.conname AS name, c.confrelid::regclass::text AS parent,
            ARRAY(SELECT a.attname::text FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, i)
                  JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum ORDER BY k.i) AS columns
     FROM pg_constraint c
     WHERE c.contype = 'f' AND c.connamespace = 'public'::regnamespace
     ORDER BY 1`,
  );
  return rows;
}

async function rlsState(
  migrator: pg.Pool,
  table: string,
): Promise<{ enabled: boolean; forced: boolean; policies: string[] } | undefined> {
  const { rows } = await migrator.query<{ enabled: boolean; forced: boolean; policies: string[] }>(
    `SELECT c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
            ARRAY(SELECT p.polname::text FROM pg_policy p WHERE p.polrelid = c.oid ORDER BY 1) AS policies
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relname = $1`,
    [table],
  );
  return rows[0];
}

const countOn = async (client: pg.ClientBase, table: string): Promise<number | undefined> =>
  (await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${quote(table)}`)).rows[0]?.n;
const count = (tx: UserTx, table: string) => countOn(tx.client, table);
const updateAll = async (tx: UserTx, table: string) =>
  (await tx.client.query(`UPDATE ${quote(table)} SET ${ownerColumn(table)} = ${ownerColumn(table)}`)).rowCount;
const deleteAll = async (tx: UserTx, table: string) => (await tx.client.query(`DELETE FROM ${quote(table)}`)).rowCount;

describe("user isolation", () => {
  const migratorUrl = inject("migratorUrl");
  const runtimeUrl = inject("runtimeUrl");
  const parents = newParents();
  const userA = randomUUID();
  // User B owns no rows, so everything B can see, change or delete would be user A's.
  const userB = randomUUID();
  let migrator: pg.Pool;
  let runtime: pg.Pool;

  const insertAs = (tx: UserTx, table: string, owner: string) => databaseError(fixtures[table]!(tx, owner, parents));

  beforeAll(async () => {
    migrator = createPool(migratorUrl, 2);
    runtime = createPool(runtimeUrl, 4);
    await withUser(runtime, userA, async (tx) => {
      for (const table of tables) await insertAs(tx, table, userA);
    });
  });

  afterAll(async () => {
    await runtime.end();
    await migrator.end();
  });

  it("every public table has a fixture", async () => {
    expect(new Set(await publicTables(migrator))).toEqual(new Set(Object.keys(fixtures)));
  });

  it("every public table has RLS enabled and forced with one user_isolation policy", async () => {
    for (const t of await publicTables(migrator)) {
      expect(await rlsState(migrator, t)).toEqual({ enabled: true, forced: true, policies: ["user_isolation"] });
    }
  });

  it.each(tables)("user B cannot read, update, delete or insert into %s rows of user A", async (t) => {
    await withUser(runtime, userB, async (tx) => {
      expect(await count(tx, t)).toBe(0);
      expect(await updateAll(tx, t)).toBe(0);
      expect(await deleteAll(tx, t)).toBe(0);
    });
    await expect(withUser(runtime, userB, (tx) => insertAs(tx, t, userA))).rejects.toThrow(/row-level security/);
    await withUser(runtime, userA, async (tx) => expect(await count(tx, t)).toBe(1));
  });

  it("every foreign key between user tables has a cross-user probe; keys to users are the owner column", async () => {
    const keys = await foreignKeys(migrator);
    expect(keys.filter((key) => key.parent === "users").map((key) => key.columns)).toEqual(
      keys.filter((key) => key.parent === "users").map(() => ["user_id"]),
    );
    expect(new Set(keys.filter((key) => key.parent !== "users").map((key) => key.name))).toEqual(
      new Set(Object.keys(crossUserProbes)),
    );
  });

  it.each(Object.keys(crossUserProbes))("user B cannot point a row at user A's parent through %s", async (fk) => {
    const attempt = withUser(runtime, userB, async (tx) => {
      // B's own complete set of rows, so every reference but the probed one is valid. Rolled back below.
      const own = newParents();
      for (const table of tables) await fixtures[table]!(tx, userB, own);
      await tx.client.query("SET CONSTRAINTS ALL IMMEDIATE");
      await crossUserProbes[fk]!(tx, own, parents);
      throw new Error(`${fk} accepted a row pointing at another user's parent`);
    });
    await expect(databaseError(attempt)).rejects.toMatchObject({ code: "23503", constraint: fk });
  });

  it("withUser rejects when fn swallowed a database error, and nothing it wrote is kept", async () => {
    const id = await createTestUser(runtime);
    const conversationId = randomUUID();
    await expect(
      withUser(runtime, id, async (tx) => {
        await tx.db.insert(schema.conversations).values({ id: conversationId, userId: id, title: "Lost" });
        await tx.client.query("SELECT 1 / 0").catch(() => undefined);
      }),
    ).rejects.toBeInstanceOf(TransactionAbortedError);
    await withUser(runtime, id, async (tx) => expect(await count(tx, "conversations")).toBe(0));
  });

  it("no user id set means no rows", async () => {
    // A connection that never ran withUser: the setting is missing (NULL), so no row matches.
    const fresh = createPool(runtimeUrl, 1);
    try {
      const client = await fresh.connect();
      try {
        await client.query("BEGIN");
        for (const t of tables) expect(await countOn(client, t)).toBe(0);
        await client.query("ROLLBACK");
      } finally {
        client.release();
      }
      // The same connection after a withUser: the setting is back to '', which is not a uuid, so a query outside
      // withUser fails instead of returning rows.
      await withUser(fresh, userA, async (tx) => expect(await count(tx, "documents")).toBe(1));
      await expect(fresh.query("SELECT count(*) FROM documents")).rejects.toThrow(/invalid input syntax for type uuid/);
    } finally {
      await fresh.end();
    }
  });

  it("a job sent with createEnqueue inside a rolled-back withUser does not exist", async () => {
    const boss = new PgBoss({ connectionString: runtimeUrl, migrate: false, supervise: false, schedule: false });
    await boss.start();
    try {
      const enqueue = createEnqueue(boss);
      const rolledBack = randomUUID();
      const committed = randomUUID();
      const startAfter = new Date(Date.now() + 60 * 60 * 1000);

      await expect(
        withUser(runtime, userA, async (tx) => {
          await enqueue(tx, "ingest", { marker: rolledBack });
          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");
      await withUser(runtime, userA, (tx) => enqueue(tx, "ingest", { marker: committed }, { startAfter }));

      expect(await boss.findJobs("ingest", { data: { marker: rolledBack } })).toHaveLength(0);
      const jobs = await boss.findJobs("ingest", { data: { marker: committed } });
      expect(jobs.map((job) => job.startAfter.getTime())).toEqual([startAfter.getTime()]);
    } finally {
      await boss.stop({ graceful: false });
    }
  });

  it("ensureUser is idempotent and creates the corpus row", async () => {
    const id = randomUUID();
    await ensureUser(runtime, id);
    await ensureUser(runtime, id);
    await withUser(runtime, id, async (tx) => {
      expect(await tx.db.select({ id: schema.users.id }).from(schema.users)).toEqual([{ id }]);
      expect(await tx.db.select().from(schema.usersCorpus)).toEqual([{ userId: id, rev: 0 }]);
    });
  });

  it("ensureUser moves last_seen_at at most once an hour", async () => {
    const id = await createTestUser(runtime);
    const setLastSeen = (interval: string) =>
      withUser(runtime, id, (tx) =>
        tx.client.query(`UPDATE users SET last_seen_at = now() - $1::interval`, [interval]),
      );
    const lastSeenWithin = (interval: string) =>
      withUser(
        runtime,
        id,
        async (tx) =>
          (
            await tx.client.query<{ within: boolean }>(
              "SELECT last_seen_at > now() - $1::interval AS within FROM users",
              [interval],
            )
          ).rows[0]?.within,
      );

    await setLastSeen("30 minutes");
    await ensureUser(runtime, id);
    expect(await lastSeenWithin("29 minutes")).toBe(false);

    await setLastSeen("2 hours");
    await ensureUser(runtime, id);
    expect(await lastSeenWithin("1 minute")).toBe(true);
  });

  it("set_config does not leak past the transaction on a pooled connection", async () => {
    const single = createPool(runtimeUrl, 1);
    try {
      const setting = async (client: Pick<pg.Pool, "query">) =>
        (await client.query<{ value: string | null }>("SELECT current_setting('app.user_id', true) AS value")).rows[0]
          ?.value;
      expect(await withUser(single, userA, (tx) => setting(tx.client))).toBe(userA);
      expect(["", null]).toContain(await setting(single));
    } finally {
      await single.end();
    }
  });
});
