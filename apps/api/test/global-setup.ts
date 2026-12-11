// Starts one throwaway Postgres (roles and migrations applied) and one Redis for the whole run, and hands their URLs
// to the tests: inject("runtimeUrl") and inject("redisUrl").
import { startTestDatabase, startTestRedis } from "@doc-chat/db/testing";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    migratorUrl: string;
    runtimeUrl: string;
    redisUrl: string;
  }
}

const stops: Array<() => Promise<void>> = [];

export async function setup(project: TestProject): Promise<void> {
  const [database, redis] = await Promise.all([startTestDatabase(), startTestRedis()]);
  stops.push(database.stop, redis.stop);
  project.provide("migratorUrl", database.migratorUrl);
  project.provide("runtimeUrl", database.runtimeUrl);
  project.provide("redisUrl", redis.url);
}

export async function teardown(): Promise<void> {
  await Promise.all(stops.map((stop) => stop()));
}
