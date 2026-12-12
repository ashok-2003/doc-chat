// ensureRoles and assertRuntimeRoleIsolated against a bare Postgres of their own: role passwords are cluster-wide, so
// they must not run on the database the other test files share.
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assertRuntimeRoleIsolated, ensureRoles, rolePassword, RoleBootstrapError } from "../src/bootstrap-roles.js";
import { migrate } from "../src/migrate.js";
import { startBareDatabase } from "../src/testing.js";

const SEED_A = "seed-a-".padEnd(32, "a");
const SEED_B = "seed-b-".padEnd(32, "b");

let adminUrl: string;
let stop: () => Promise<void>;

beforeAll(async () => {
  const db = await startBareDatabase();
  adminUrl = db.adminUrl;
  stop = db.stop;
}, 180_000);
afterAll(async () => {
  await stop?.();
});

async function asUser<T>(url: string, run: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}
const admin = <T>(run: (client: pg.Client) => Promise<T>) => asUser(adminUrl, run);

describe("rolePassword", () => {
  it("is a stable hex HMAC that differs by role and by seed", () => {
    expect(rolePassword(SEED_A, "app_migrator")).toBe(rolePassword(SEED_A, "app_migrator"));
    expect(rolePassword(SEED_A, "app_migrator")).toMatch(/^[0-9a-f]{64}$/);
    expect(rolePassword(SEED_A, "app_migrator")).not.toBe(rolePassword(SEED_A, "app_runtime"));
    expect(rolePassword(SEED_A, "app_runtime")).not.toBe(rolePassword(SEED_B, "app_runtime"));
  });
});

describe("ensureRoles", () => {
  it("creates both roles and returns working URLs", async () => {
    const urls = await ensureRoles(adminUrl, SEED_A);
    expect(
      await asUser(urls.migratorUrl, async (c) => (await c.query("select current_user")).rows[0].current_user),
    ).toBe("app_migrator");
    expect(
      await asUser(urls.runtimeUrl, async (c) => (await c.query("select current_user")).rows[0].current_user),
    ).toBe("app_runtime");
  });

  it("is idempotent and rotates passwords from the seed", async () => {
    const a = await ensureRoles(adminUrl, SEED_A);
    const b = await ensureRoles(adminUrl, SEED_B);
    await expect(asUser(a.runtimeUrl, (c) => c.query("select 1"))).rejects.toMatchObject({ code: "28P01" });
    await expect(asUser(a.migratorUrl, (c) => c.query("select 1"))).rejects.toMatchObject({ code: "28P01" });
    await asUser(b.runtimeUrl, (c) => c.query("select 1"));
    await asUser(b.migratorUrl, (c) => c.query("select 1"));
  });

  it("two concurrent calls both succeed", async () => {
    const [x, y] = await Promise.all([ensureRoles(adminUrl, SEED_A), ensureRoles(adminUrl, SEED_A)]);
    expect(x).toEqual(y);
    await asUser(x.runtimeUrl, (c) => c.query("select 1"));
  });

  it("rejects a seed that is too short", async () => {
    await expect(ensureRoles(adminUrl, "short")).rejects.toThrow(RoleBootstrapError);
  });

  it("grants match 10-roles.sql: tables are readable and public is closed to app_runtime", async () => {
    const urls = await ensureRoles(adminUrl, SEED_A);
    await migrate(urls.migratorUrl);
    await asUser(urls.runtimeUrl, async (c) => {
      await c.query("select count(*) from users");
      await c.query("select count(*) from documents");
      await expect(c.query("create table public.nope (id int)")).rejects.toMatchObject({ code: "42501" });
      // no temp tables either
      await expect(c.query("create temp table t (id int)")).rejects.toMatchObject({ code: "42501" });
    });
    expect(
      await admin(async (c) => (await c.query("select 1 from pg_extension where extname = 'vector'")).rowCount),
    ).toBe(1);
  });
});

describe("assertRuntimeRoleIsolated", () => {
  it("passes for the roles ensureRoles made", async () => {
    const urls = await ensureRoles(adminUrl, SEED_A);
    await migrate(urls.migratorUrl);
    await assertRuntimeRoleIsolated(urls.runtimeUrl);
  });

  it("rejects a BYPASSRLS role", async () => {
    const urls = await ensureRoles(adminUrl, SEED_A);
    await admin((c) => c.query("alter role app_runtime bypassrls"));
    try {
      await expect(assertRuntimeRoleIsolated(urls.runtimeUrl)).rejects.toThrow(/BYPASSRLS/);
    } finally {
      await admin((c) => c.query("alter role app_runtime nobypassrls"));
    }
    await assertRuntimeRoleIsolated(urls.runtimeUrl);
  });

  it("rejects a superuser", async () => {
    const urls = await ensureRoles(adminUrl, SEED_A);
    await admin((c) => c.query("alter role app_runtime superuser"));
    try {
      await expect(assertRuntimeRoleIsolated(urls.runtimeUrl)).rejects.toThrow(/superuser/);
    } finally {
      await admin((c) => c.query("alter role app_runtime nosuperuser"));
    }
  });

  it("rejects a role that owns a public table", async () => {
    const urls = await ensureRoles(adminUrl, SEED_A);
    await admin(async (c) => {
      await c.query("create table public.owned_by_runtime (id int)");
      await c.query("alter table public.owned_by_runtime owner to app_runtime");
    });
    try {
      await expect(assertRuntimeRoleIsolated(urls.runtimeUrl)).rejects.toThrow(/owns/);
    } finally {
      await admin((c) => c.query("drop table public.owned_by_runtime"));
    }
  });
});

describe("ensureRoles without CREATEROLE", () => {
  it("a CREATE ROLE refusal names the cause", async () => {
    const db = await startBareDatabase();
    try {
      await asUser(db.adminUrl, (c) => c.query("create role plain_admin login password 'plain-admin-pw' nocreaterole"));
      const plain = db.adminUrl.replace(/\/\/[^@]*@/, "//plain_admin:plain-admin-pw@");
      const error = await ensureRoles(plain, SEED_A).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(RoleBootstrapError);
      expect((error as Error).message).toContain("CREATE ROLE was refused");
      expect((error as Error).message).not.toContain("plain-admin-pw");
    } finally {
      await db.stop();
    }
  }, 180_000);
});
