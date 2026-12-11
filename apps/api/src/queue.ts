import { createEnqueue, type Enqueue } from "@doc-chat/db";
import { PgBoss } from "pg-boss";

/**
 * pg-boss for the API: it only sends jobs. The migrator role owns the schema and the queues (see `migrate()` in
 * @doc-chat/db), and app_runtime cannot run DDL, so schema changes, supervision, maintenance, scheduling and stats
 * snapshots are all off.
 */
export async function startQueue(
  runtimeUrl: string,
): Promise<{ boss: PgBoss; enqueue: Enqueue; stop(): Promise<void> }> {
  const boss = new PgBoss({
    connectionString: runtimeUrl,
    migrate: false,
    supervise: false,
    schedule: false,
    persistQueueStats: false,
    persistWarnings: false,
    registerInstance: false,
  });
  boss.on("error", () => {
    // Connection errors surface on the next send; a message here could carry SQL text.
  });
  await boss.start();
  return {
    boss,
    enqueue: createEnqueue(boss),
    stop: () => boss.stop({ graceful: true }),
  };
}
