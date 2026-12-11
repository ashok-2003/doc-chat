// Brings a database up to date. Runs as app_migrator, which owns every table; app_runtime only gets data access.
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate as applyMigrations } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { PgBoss } from "pg-boss";
import { QUEUES } from "./queue.js";

const migrationsFolder = fileURLToPath(new URL("../migrations", import.meta.url));

// pg-boss keeps its tables in its own schema, outside row-level security: job data holds ids only.
const RUNTIME_PGBOSS_GRANTS = `
  GRANT USAGE ON SCHEMA pgboss TO app_runtime;
  GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA pgboss TO app_runtime;
  GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA pgboss TO app_runtime;
  GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pgboss TO app_runtime;
`;

/** 1) the SQL migrations, 2) pg-boss's schema and the app's queues, 3) app_runtime's access to pg-boss. Idempotent. */
export async function migrate(migratorUrl: string): Promise<void> {
  const client = new pg.Client({ connectionString: migratorUrl });
  await client.connect();
  try {
    await applyMigrations(drizzle(client), { migrationsFolder });

    const boss = new PgBoss({
      connectionString: migratorUrl,
      migrate: true,
      supervise: false,
      schedule: false,
      registerInstance: false,
    });
    await boss.start();
    try {
      for (const queue of QUEUES) await boss.createQueue(queue);
    } finally {
      await boss.stop();
    }

    await client.query(RUNTIME_PGBOSS_GRANTS);
  } finally {
    await client.end();
  }
}
