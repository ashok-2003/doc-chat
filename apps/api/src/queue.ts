import { createEnqueue, type Enqueue } from "@doc-chat/db";
import { PgBoss } from "pg-boss";

/**
 * pg-boss for the API: it only sends jobs. The migrator role owns the schema and the queues (see `migrate()` in
 * @doc-chat/db), and app_runtime cannot run DDL, so schema changes, supervision, maintenance, scheduling and stats
 * snapshots are all off.
 */
export async function startQueue(
  runtimeUrl: string,
  onError: (error: unknown) => void = () => {},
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
  // The caller logs name and code only: a message could carry SQL text.
  boss.on("error", onError);
  await boss.start();
  return {
    boss,
    enqueue: createEnqueue(boss),
    stop: () => boss.stop({ graceful: true }),
  };
}
