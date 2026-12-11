// Starts one throwaway Postgres (roles and migrations applied) for the whole run and hands its URLs to the tests.
import { startTestDatabase } from "@doc-chat/db/testing";
import type { TestProject } from "vitest/node";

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
