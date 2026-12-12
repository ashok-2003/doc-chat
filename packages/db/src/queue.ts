// Background jobs (pg-boss). A job is sent on the caller's transaction, so it exists only if that transaction commits.
// Job data holds ids only: never document text, quotes, questions or answers.
import type { PgBoss } from "pg-boss";
import type { UserTx } from "./with-user.js";

export const QUEUES = ["ingest", "purge-files"] as const;
export type QueueName = (typeof QUEUES)[number];

export type Enqueue = (
  tx: UserTx,
  queue: QueueName,
  data: Record<string, unknown>,
  opts?: { startAfter?: Date; singletonKey?: string },
) => Promise<void>;

/** `boss` must be started; it reads queue settings on its own connection, and the job insert runs on `tx`. */
export function createEnqueue(boss: PgBoss): Enqueue {
  return async (tx, queue, data, opts) => {
    await boss.send(queue, data, { ...opts, db: { executeSql: (text, values) => tx.client.query(text, values) } });
  };
}
