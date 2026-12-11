// Starts one throwaway Postgres for the whole test run (roles from docker/postgres-init/10-roles.sql, then every
// migration) and hands its URLs to the tests: inject("migratorUrl") and inject("runtimeUrl").
import type { TestProject } from "vitest/node";
import { startTestDatabase } from "../src/testing.js";

declare module "vitest" {
  export interface ProvidedContext {
    migratorUrl: string;
    runtimeUrl: string;
  }
}

let stop: (() => Promise<void>) | undefined;

export async function setup(project: TestProject): Promise<void> {
  const database = await startTestDatabase();
  stop = database.stop;
  project.provide("migratorUrl", database.migratorUrl);
  project.provide("runtimeUrl", database.runtimeUrl);
}

export async function teardown(): Promise<void> {
  await stop?.();
}
