import { DrizzleQueryError } from "drizzle-orm";

/** Drizzle wraps a failed query in "Failed query: <sql>"; tests match on Postgres's own message, kept as the cause. */
export function databaseError<T>(query: PromiseLike<T>): Promise<T> {
  return Promise.resolve(query).catch((error: unknown) => {
    throw error instanceof DrizzleQueryError && error.cause ? error.cause : error;
  });
}
