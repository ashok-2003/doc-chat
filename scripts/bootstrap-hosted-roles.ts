// Creates the two database roles on a hosted Postgres (Railway), the hosted counterpart of docker/postgres-init/10-roles.sql.
// Run once, as the hosted admin, before the first deploy (docs/deploy.md). Safe to run again:
//   - a missing role is created with its password from the environment;
//   - an existing role keeps its password (verify only) unless --rotate-passwords is given;
//   - the grants are all idempotent.
// Environment: ADMIN_DATABASE_URL (superuser), APP_MIGRATOR_PASSWORD and APP_RUNTIME_PASSWORD (16+ characters, needed
// only for a role that does not exist yet). Passwords are never printed.
import { pathToFileURL } from "node:url";
import { planBootstrap, type ExistingRole } from "@doc-chat/db";
import pg from "pg";

// Kept importable from here for this script's tests; the planner itself lives in @doc-chat/db.
export { planBootstrap, quoteIdent, quoteLiteral, type ExistingRole, type PlanInput, type Step } from "@doc-chat/db";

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
