// Creates the two database roles on a hosted Postgres (Railway), the hosted counterpart of docker/postgres-init/10-roles.sql.
// Run once, as the hosted admin, before the first deploy (docs/deploy.md). Safe to run again:
//   - a missing role is created with its password from the environment;
//   - an existing role keeps its password (verify only) unless --rotate-passwords is given;
//   - the grants are all idempotent.
// Environment: ADMIN_DATABASE_URL (superuser), APP_MIGRATOR_PASSWORD and APP_RUNTIME_PASSWORD (16+ characters, needed
// only for a role that does not exist yet). Passwords are never printed.
import { pathToFileURL } from "node:url";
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

async function main(): Promise<void> {
  const url = process.env.ADMIN_DATABASE_URL;
  if (!url) {
    console.error("ADMIN_DATABASE_URL is not set (the hosted Postgres admin URL).");
    process.exit(1);
  }
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const { rows: db } = await client.query<{ name: string }>("SELECT current_database() AS name");
    const { rows: existing } = await client.query<ExistingRole>(
      "SELECT rolname, rolcanlogin, rolbypassrls, rolsuper FROM pg_roles WHERE rolname IN ('app_migrator', 'app_runtime')",
    );
    const plan = planBootstrap({
      database: db[0]!.name,
      existing,
      migratorPassword: process.env.APP_MIGRATOR_PASSWORD,
      runtimePassword: process.env.APP_RUNTIME_PASSWORD,
      rotatePasswords: process.argv.includes("--rotate-passwords"),
    });
    await client.query("BEGIN");
    try {
      for (const step of plan) {
        await client.query(step.sql);
        console.log(`ok  ${step.label}`);
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
    const kept = existing.map((r) => r.rolname);
    console.log(`done: database ${db[0]!.name}; roles already present: ${kept.length ? kept.join(", ") : "none"}`);
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    // The message can carry connection details or SQL text: print the error's name and code only.
    const e = error as { name?: unknown; code?: unknown; message?: unknown };
    const own = typeof e.message === "string" && e.message.includes("must be set") ? e.message : "";
    console.error(`bootstrap failed: ${String(e.name)} ${String(e.code ?? "")} ${own}`.trim());
    process.exit(1);
  });
}
