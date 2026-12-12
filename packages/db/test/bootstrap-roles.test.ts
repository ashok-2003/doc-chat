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

  it("rejects a role that is a member of another role", async () => {
    const urls = await ensureRoles(adminUrl, SEED_A);
    await admin((c) => c.query("grant app_migrator to app_runtime"));
    try {
      await expect(assertRuntimeRoleIsolated(urls.runtimeUrl)).rejects.toThrow(/member of/);
    } finally {
      await admin((c) => c.query("revoke app_migrator from app_runtime"));
    }
  });

  it.each([
    [
      "a view",
      "create view public.v_owned as select 1 as x",
      "alter view public.v_owned owner to app_runtime",
      "drop view public.v_owned",
      /relation/,
    ],
    [
      "a sequence",
      "create sequence public.s_owned",
      "alter sequence public.s_owned owner to app_runtime",
      "drop sequence public.s_owned",
      /relation/,
    ],
    [
      "a function",
      "create function public.f_owned() returns int language sql as 'select 1'",
      "alter function public.f_owned() owner to app_runtime",
      "drop function public.f_owned()",
      /function/,
    ],
    [
      "a schema",
      "create schema sch_owned",
      "alter schema sch_owned owner to app_runtime",
      "drop schema sch_owned",
      /schema/,
    ],
  ])("rejects a role that owns %s", async (_name, create, chown, drop, expected) => {
    const urls = await ensureRoles(adminUrl, SEED_A);
    await admin(async (c) => {
      await c.query(create);
      await c.query(chown);
    });
    try {
      await expect(assertRuntimeRoleIsolated(urls.runtimeUrl)).rejects.toThrow(expected);
    } finally {
      await admin((c) => c.query(drop));
    }
  });

  it("rejects a role that owns the database", async () => {
    const urls = await ensureRoles(adminUrl, SEED_A);
    await admin((c) => c.query("alter database doc_chat owner to app_runtime"));
    try {
      await expect(assertRuntimeRoleIsolated(urls.runtimeUrl)).rejects.toThrow(/owns the database/);
    } finally {
      await admin((c) => c.query("alter database doc_chat owner to app_migrator"));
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

describe("ensureRoles for a Render-shaped admin (not a superuser)", () => {
  let db: Awaited<ReturnType<typeof startBareDatabase>>;
  let renderUrl: string;
  let trusted: boolean | undefined;

  beforeAll(async () => {
    db = await startBareDatabase();
    await asUser(db.adminUrl, async (c) => {
      await c.query("create role render_admin login password 'render-admin-pw' createrole createdb");
      await c.query("create database render_db owner render_admin");
      trusted = (await c.query("select trusted from pg_available_extension_versions where name = 'vector'")).rows[0]
        ?.trusted;
    });
    const url = new URL(db.adminUrl);
    url.pathname = "/render_db";
    url.username = "render_admin";
    url.password = "render-admin-pw";
    renderUrl = url.toString();
    const superUrl = new URL(db.adminUrl);
    superUrl.pathname = "/render_db";
    // Not a trusted extension: Render lets its user create it, which a plain container cannot show, so create it here.
    if (!trusted) await asUser(superUrl.toString(), (c) => c.query("create extension if not exists vector"));
  }, 180_000);
  afterAll(async () => {
    await db?.stop();
  });

  it("works when the platform made its admin the explicit owner of schema public (seen on Render)", async () => {
    await asUser(db.adminUrl, (c) => c.query("create database render_db2 owner render_admin"));
    const superUrl = new URL(db.adminUrl);
    superUrl.pathname = "/render_db2";
    await asUser(superUrl.toString(), async (c) => {
      await c.query("alter schema public owner to render_admin");
      if (!trusted) await c.query("create extension if not exists vector");
    });
    const adminUrl = new URL(renderUrl);
    adminUrl.pathname = "/render_db2";
    const urls = await ensureRoles(adminUrl.toString(), SEED_A);
    await migrate(urls.migratorUrl);
    await assertRuntimeRoleIsolated(urls.runtimeUrl);
    await asUser(adminUrl.toString(), async (c) => {
      const owner = await c.query("select nspowner::regrole::text as owner from pg_namespace where nspname = 'public'");
      expect(owner.rows[0].owner).toBe("app_migrator");
    });
  });

  it("works, twice, and the migrator can migrate; the runtime role is isolated and reads under RLS", async () => {
    await ensureRoles(renderUrl, SEED_A);
    const urls = await ensureRoles(renderUrl, SEED_A);
    await migrate(urls.migratorUrl);
    await asUser(urls.runtimeUrl, (c) => c.query("select count(*) from documents"));
    await assertRuntimeRoleIsolated(urls.runtimeUrl);
    await asUser(urls.runtimeUrl, async (c) => {
      await expect(c.query("create table public.nope (id int)")).rejects.toMatchObject({ code: "42501" });
    });
    await asUser(renderUrl, async (c) => {
      const owner = await c.query(
        "select pg_get_userbyid(datdba) as owner, has_database_privilege('public', datname, 'TEMPORARY') as pub from pg_database where datname = current_database()",
      );
      expect(owner.rows[0].owner).toBe("app_migrator");
      const temp = await c.query(
        "select (select count(*) from aclexplode(datacl) a where a.grantee = 0 and a.privilege_type = 'TEMPORARY')::int as n from pg_database where datname = current_database()",
      );
      expect(temp.rows[0].n).toBe(0);
      // the runtime role is never a member of the migrator or of the admin
      const members = await c.query(
        "select count(*)::int as n from pg_auth_members m join pg_roles r on r.oid = m.member where r.rolname = 'app_runtime'",
      );
      expect(members.rows[0].n).toBe(0);
    });
  });

  it("two concurrent calls both succeed", async () => {
    const [x, y] = await Promise.all([ensureRoles(renderUrl, SEED_B), ensureRoles(renderUrl, SEED_B)]);
    expect(x).toEqual(y);
    await asUser(x.migratorUrl, (c) => c.query("select 1"));
  });

  it("names the role and attribute when a non-superuser admin cannot fix them", async () => {
    await asUser(db.adminUrl, (c) => c.query("alter role app_runtime bypassrls"));
    try {
      const error = await ensureRoles(renderUrl, SEED_A).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(RoleBootstrapError);
      expect((error as Error).message).toMatch(/app_runtime.*BYPASSRLS/);
    } finally {
      await asUser(db.adminUrl, (c) => c.query("alter role app_runtime nobypassrls"));
    }
  });

  it("a failing step other than CREATE ROLE reports its label and SQLSTATE, not a refused CREATE ROLE", async () => {
    // an admin with CREATEROLE that does not own the database cannot hand it over
    await asUser(db.adminUrl, async (c) => {
      await c.query("create role other_admin login password 'other-admin-pw' createrole");
    });
    const url = new URL(renderUrl);
    url.username = "other_admin";
    url.password = "other-admin-pw";
    const error = await ensureRoles(url.toString(), SEED_A).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RoleBootstrapError);
    const message = (error as Error).message;
    expect(message).not.toContain("CREATE ROLE was refused");
    expect(message).toMatch(/SQLSTATE 42501|SQLSTATE 42/);
    expect(message).not.toContain("other-admin-pw");
  });
});
