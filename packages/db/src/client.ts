import pg from "pg";

/** A connection pool. The API and worker pass the app_runtime URL; migrations use their own connection. */
export function createPool(url: string, max = 10): pg.Pool {
  return new pg.Pool({ connectionString: url, max });
}
