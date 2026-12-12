import { positiveIntFromEnv } from "@doc-chat/shared";
import pg from "pg";

/** DB_POOL_MAX, or 10: a small hosted database may allow fewer connections than the default needs. */
export function poolMaxFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  return positiveIntFromEnv(env.DB_POOL_MAX, 10);
}

/** A connection pool. The API and worker pass the app_runtime URL; migrations use their own connection. */
export function createPool(url: string, max = poolMaxFromEnv()): pg.Pool {
  return new pg.Pool({ connectionString: url, max });
}
