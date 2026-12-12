import { describe, expect, it } from "vitest";
import { planBootstrap, quoteIdent, quoteLiteral, type ExistingRole } from "../bootstrap-hosted-roles.js";

const PW_M = "m".repeat(24);
const PW_R = "r".repeat(24);
const base = { database: "railway", migratorPassword: PW_M, runtimePassword: PW_R, existing: [] as ExistingRole[] };
const sqlOf = (plan: { sql: string }[]) => plan.map((s) => s.sql).join("\n");

describe("quoting", () => {
  it("doubles single quotes and uses E'' when a backslash is present", () => {
    expect(quoteLiteral("a'b")).toBe("'a''b'");
    expect(quoteLiteral("a\\b")).toBe("E'a\\\\b'");
  });
  it("rejects NUL bytes", () => {
    expect(() => quoteLiteral("a\0b")).toThrow();
  });
  it("quotes identifiers", () => {
    expect(quoteIdent('we"ird')).toBe('"we""ird"');
  });
});

describe("planBootstrap on an empty database", () => {
  const sql = sqlOf(planBootstrap(base));

  it("creates both roles as login, no RLS bypass", () => {
    expect(sql).toContain(`CREATE ROLE app_migrator LOGIN PASSWORD '${PW_M}' NOBYPASSRLS`);
    expect(sql).toContain(`CREATE ROLE app_runtime LOGIN PASSWORD '${PW_R}' NOBYPASSRLS`);
  });

  it("grants what docker/postgres-init/10-roles.sql grants", () => {
    expect(sql).toContain('ALTER DATABASE "railway" OWNER TO app_migrator');
    expect(sql).toContain("GRANT USAGE ON SCHEMA public TO app_runtime");
    expect(sql).toContain(
      "ALTER DEFAULT PRIVILEGES FOR ROLE app_migrator IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_runtime",
    );
    expect(sql).toContain(
      "ALTER DEFAULT PRIVILEGES FOR ROLE app_migrator IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO app_runtime",
    );
    expect(sql).toContain('REVOKE TEMPORARY ON DATABASE "railway" FROM PUBLIC');
    expect(sql).toContain("CREATE EXTENSION IF NOT EXISTS vector");
  });

  it("local init SQL still contains the grants this plan repeats", async () => {
    const { readFile } = await import("node:fs/promises");
    const init = await readFile(new URL("../../docker/postgres-init/10-roles.sql", import.meta.url), "utf8");
    const flat = init.replace(/\s+/g, " ");
    for (const grant of [
      "GRANT USAGE ON SCHEMA public TO app_runtime;",
      "GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_runtime;",
      "GRANT USAGE, SELECT ON SEQUENCES TO app_runtime;",
      "CREATE EXTENSION IF NOT EXISTS vector;",
    ])
      expect(flat).toContain(grant);
  });

  it("escapes a hostile database name", () => {
    expect(sqlOf(planBootstrap({ ...base, database: 'x"; DROP ROLE y; --' }))).toContain('"x""; DROP ROLE y; --"');
  });
});

describe("planBootstrap when the roles already exist", () => {
  const healthy: ExistingRole[] = [
    { rolname: "app_migrator", rolcanlogin: true, rolbypassrls: false, rolsuper: false },
    { rolname: "app_runtime", rolcanlogin: true, rolbypassrls: false, rolsuper: false },
  ];

  it("neither creates the roles nor touches their passwords, and needs no passwords", () => {
    const sql = sqlOf(planBootstrap({ database: "doc_chat", existing: healthy }));
    expect(sql).not.toMatch(/CREATE ROLE/);
    expect(sql).not.toMatch(/PASSWORD/);
    expect(sql).not.toMatch(/ALTER ROLE/);
  });

  it("repairs a role that bypasses row-level security, without a password", () => {
    const risky = healthy.map((r) => (r.rolname === "app_runtime" ? { ...r, rolbypassrls: true } : r));
    const sql = sqlOf(planBootstrap({ database: "doc_chat", existing: risky }));
    expect(sql).toContain("ALTER ROLE app_runtime LOGIN NOBYPASSRLS NOSUPERUSER");
    expect(sql).not.toMatch(/PASSWORD/);
  });

  it("changes passwords only when asked to rotate", () => {
    const sql = sqlOf(planBootstrap({ ...base, existing: healthy, rotatePasswords: true }));
    expect(sql).toContain(`ALTER ROLE app_migrator PASSWORD '${PW_M}'`);
    expect(sql).toContain(`ALTER ROLE app_runtime PASSWORD '${PW_R}'`);
  });
});

describe("password rules", () => {
  it("requires a password of at least 16 characters when a role must be created", () => {
    expect(() => planBootstrap({ ...base, migratorPassword: undefined })).toThrow(/APP_MIGRATOR_PASSWORD/);
    expect(() => planBootstrap({ ...base, runtimePassword: "short" })).toThrow(/APP_RUNTIME_PASSWORD/);
  });
  it("the labels never contain a password", () => {
    const labels = planBootstrap(base)
      .map((s) => s.label)
      .join("\n");
    expect(labels).not.toContain(PW_M);
    expect(labels).not.toContain(PW_R);
  });
});
