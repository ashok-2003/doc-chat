// The only way the API and worker reach user data: one transaction with the user's id set for row-level security.
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Pool, PoolClient } from "pg";
import * as schema from "./schema.js";

export type UserTx = { db: NodePgDatabase<typeof schema>; client: PoolClient; userId: string };

/**
 * A statement inside withUser failed and fn carried on (it caught the error), so Postgres rolled the whole transaction
 * back at COMMIT: nothing fn wrote was kept. To survive an expected failure, run that statement under a SAVEPOINT.
 */
export class TransactionAbortedError extends Error {
  constructor() {
    super("The transaction was rolled back at commit because a statement in it had failed.");
    this.name = "TransactionAbortedError";
  }
}

/**
 * Runs `fn` in one transaction as `userId`: BEGIN, set app.user_id for this transaction only, fn, COMMIT (ROLLBACK if
 * anything throws). The setting ends with the transaction, so the pooled connection carries nothing to its next user.
 * Rejects with TransactionAbortedError when fn returned but the transaction had already failed.
 */
export async function withUser<T>(pool: Pool, userId: string, fn: (tx: UserTx) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let healthy = true;
  try {
    await client.query("BEGIN");
    await client.query("select set_config('app.user_id', $1, true)", [userId]);
    const result = await fn({ db: drizzle(client, { schema }), client, userId });
    // An aborted transaction answers COMMIT with ROLLBACK instead of an error.
    if ((await client.query("COMMIT")).command === "ROLLBACK") throw new TransactionAbortedError();
    return result;
  } catch (error) {
    // A connection that can't even roll back is closed instead of going back to the pool.
    await client.query("ROLLBACK").catch(() => {
      healthy = false;
    });
    throw error;
  } finally {
    client.release(!healthy);
  }
}
