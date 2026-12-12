// The two database roles the app runs as, and the SQL that brings a database to the state docker/postgres-init/10-roles.sql
// creates locally. One copy of the grant list: scripts/bootstrap-hosted-roles.ts (a hosted database, by hand) and the
// one-process server (ensureRoles, at every boot) both use planBootstrap.
import { createHmac } from "node:crypto";
import pg from "pg";

export interface ExistingRole {
  rolname: string;
  rolcanlogin: boolean;
  rolbypassrls: boolean;
  rolsuper: boolean;
}
export interface Step {
  /** Safe to print: never contains a password. */
  label: string;
  sql: string;
}
export interface PlanInput {
  database: string;
  existing: ExistingRole[];
  migratorPassword?: string | undefined;
  runtimePassword?: string | undefined;
  rotatePasswords?: boolean;
}

const MIN_PASSWORD = 16;

/** A string literal as Postgres reads it with standard_conforming_strings on or off (libpq's rule: E'' if a backslash). */
export function quoteLiteral(value: string): string {
  if (value.includes("\0")) throw new Error("value contains a NUL byte");
  const body = value.replace(/'/g, "''");
  return value.includes("\\") ? `E'${body.replace(/\\/g, "\\\\")}'` : `'${body}'`;
}

export function quoteIdent(name: string): string {
  if (name.includes("\0")) throw new Error("identifier contains a NUL byte");
  return `"${name.replace(/"/g, '""')}"`;
}

function passwordFor(role: "app_migrator" | "app_runtime", value: string | undefined): string {
  const variable = role === "app_migrator" ? "APP_MIGRATOR_PASSWORD" : "APP_RUNTIME_PASSWORD";
  if (!value || value.length < MIN_PASSWORD)
    throw new Error(`${variable} must be set to at least ${MIN_PASSWORD} characters`);
  return quoteLiteral(value);
}

/** The statements that bring a database to the state docker/postgres-init/10-roles.sql creates locally. */
export function planBootstrap(input: PlanInput): Step[] {
  const db = quoteIdent(input.database);
  const steps: Step[] = [];

  for (const [role, password] of [
    ["app_migrator", input.migratorPassword],
    ["app_runtime", input.runtimePassword],
  ] as const) {
    const found = input.existing.find((r) => r.rolname === role);
    if (!found) {
      steps.push({
        label: `create role ${role}`,
        sql: `CREATE ROLE ${role} LOGIN PASSWORD ${passwordFor(role, password)} NOBYPASSRLS`,
      });
      continue;
    }
    if (!found.rolcanlogin || found.rolbypassrls || found.rolsuper)
      steps.push({ label: `fix attributes of ${role}`, sql: `ALTER ROLE ${role} LOGIN NOBYPASSRLS NOSUPERUSER` });
    if (input.rotatePasswords)
      steps.push({
        label: `rotate password of ${role}`,
        sql: `ALTER ROLE ${role} PASSWORD ${passwordFor(role, password)}`,
      });
  }

  steps.push(
    // The migrator owns the database, and so (Postgres 15+) the public schema.
    { label: "database owner is app_migrator", sql: `ALTER DATABASE ${db} OWNER TO app_migrator` },
    { label: "app_runtime can use schema public", sql: "GRANT USAGE ON SCHEMA public TO app_runtime" },
    {
      label: "default table privileges for app_runtime",
      sql: "ALTER DEFAULT PRIVILEGES FOR ROLE app_migrator IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_runtime",
    },
    {
      label: "default sequence privileges for app_runtime",
      sql: "ALTER DEFAULT PRIVILEGES FOR ROLE app_migrator IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO app_runtime",
    },
    // Temp tables outlive a transaction on a pooled connection; nobody gets to create them.
    { label: "no temp tables", sql: `REVOKE TEMPORARY ON DATABASE ${db} FROM PUBLIC` },
    // pgvector is not a trusted extension, so the admin creates it; migrations only use it.
    { label: "extension vector", sql: "CREATE EXTENSION IF NOT EXISTS vector" },
  );
  return steps;
}

/** Why the roles could not be set up. The message never carries a password, a URL or a database error's text. */
export class RoleBootstrapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RoleBootstrapError";
  }
}

type AppRole = "app_migrator" | "app_runtime";

/** The password a role gets for a seed: hex HMAC-SHA256(seed, role). Nobody ever types or sees it. */
export function rolePassword(seed: string, role: AppRole): string {
  return createHmac("sha256", seed).update(role).digest("hex");
}

const MIN_SEED = 16;
// Any fixed number: serializes concurrent boots (two instances on a deploy, a restart racing the old process).
const ADVISORY_LOCK_KEY = 7_361_904_552;

function urlWithLogin(adminUrl: string, role: AppRole, password: string): string {
  const url = new URL(adminUrl);
  url.username = role;
  url.password = password;
  return url.toString();
}

/**
 * Brings the database behind `adminUrl` to the state of docker/postgres-init/10-roles.sql and sets both passwords from
 * the seed, on every call. Idempotent; concurrent calls queue on an advisory lock. Returns the two login URLs.
 */
export async function ensureRoles(
  adminUrl: string,
  seed: string,
): Promise<{ migratorUrl: string; runtimeUrl: string }> {
  if (seed.length < MIN_SEED)
    throw new RoleBootstrapError(`ROLE_PASSWORD_SEED must be at least ${MIN_SEED} characters`);
  const migratorPassword = rolePassword(seed, "app_migrator");
  const runtimePassword = rolePassword(seed, "app_runtime");

  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    try {
      await client.query("SELECT pg_advisory_xact_lock($1)", [ADVISORY_LOCK_KEY]);
      const { rows: db } = await client.query<{ name: string }>("SELECT current_database() AS name");
      const { rows: existing } = await client.query<ExistingRole>(
        "SELECT rolname, rolcanlogin, rolbypassrls, rolsuper FROM pg_roles WHERE rolname IN ('app_migrator', 'app_runtime')",
      );
      const plan = planBootstrap({
        database: db[0]!.name,
        existing,
        migratorPassword,
        runtimePassword,
        rotatePasswords: true,
      });
      for (const step of plan) await client.query(step.sql);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw explain(error);
    }
  } finally {
    await client.end().catch(() => {});
  }
  return {
    migratorUrl: urlWithLogin(adminUrl, "app_migrator", migratorPassword),
    runtimeUrl: urlWithLogin(adminUrl, "app_runtime", runtimePassword),
  };
}

/** A database error becomes a RoleBootstrapError naming the cause by its code; the text of the error is dropped. */
function explain(error: unknown): Error {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "42501")
    return new RoleBootstrapError(
      "CREATE ROLE was refused for the database's admin user: it lacks the privilege (insufficient_privilege, 42501) to create roles, " +
        "set up their grants or create the vector extension",
    );
  if (error instanceof RoleBootstrapError) return error;
  return new RoleBootstrapError(
    `Role bootstrap failed (${typeof code === "string" ? `Postgres ${code}` : error instanceof Error ? error.name : "unknown error"})`,
  );
}

/**
 * Row-level security only protects users if the runtime role cannot skip it. Throws when the role behind `runtimeUrl` is a
 * superuser, has BYPASSRLS, or owns a table in schema public (an owner is exempt from RLS unless it is forced, and can
 * drop the policies).
 */
export async function assertRuntimeRoleIsolated(runtimeUrl: string): Promise<void> {
  const client = new pg.Client({ connectionString: runtimeUrl });
  await client.connect();
  try {
    const { rows } = await client.query<{ rolsuper: boolean; rolbypassrls: boolean; owned: string }>(
      `SELECT r.rolsuper, r.rolbypassrls,
              (SELECT count(*) FROM pg_tables t WHERE t.schemaname = 'public' AND t.tableowner = current_user) AS owned
         FROM pg_roles r WHERE r.rolname = current_user`,
    );
    const role = rows[0];
    if (!role) throw new RoleBootstrapError("The runtime role could not be inspected");
    const problems = [
      role.rolsuper && "is a superuser",
      role.rolbypassrls && "has BYPASSRLS",
      Number(role.owned) > 0 && `owns ${role.owned} table(s) in schema public`,
    ].filter(Boolean);
    if (problems.length > 0)
      throw new RoleBootstrapError(
        `The runtime database role can skip row-level security: it ${problems.join(" and ")}`,
      );
  } finally {
    await client.end().catch(() => {});
  }
}
