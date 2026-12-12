// Throwaway services for integration tests (exported as @doc-chat/db/testing), using the same images as
// docker-compose.yml. Each call starts its own container; stop() removes it.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { RedisContainer } from "@testcontainers/redis";
import pg, { type Pool } from "pg";
import { migrate } from "./migrate.js";
import { ensureUser } from "./users.js";

const repoFile = (path: string): string => fileURLToPath(new URL(`../../../${path}`, import.meta.url));

/** The image docker-compose.yml runs, so tests and local development use the same build. */
async function composeImage(name: "pgvector/pgvector" | "redis"): Promise<string> {
  const compose = await readFile(repoFile("docker-compose.yml"), "utf8");
  const image = compose.match(new RegExp(`^\\s*image:\\s*(${name}:\\S+)\\s*$`, "m"))?.[1];
  if (!image) throw new Error(`docker-compose.yml has no ${name} image`);
  return image;
}

/** Postgres with pgvector, the app's roles (docker/postgres-init/10-roles.sql) and every migration applied. */
export async function startTestDatabase(): Promise<{ migratorUrl: string; runtimeUrl: string; stop(): Promise<void> }> {
  const container = await new PostgreSqlContainer(await composeImage("pgvector/pgvector"))
    .withDatabase("doc_chat")
    .withUsername("postgres")
    .withPassword("postgres")
    // Every test file opens its own pools; the default 100 runs out as files are added.
    .withCommand(["postgres", "-c", "max_connections=300"])
    .start();
  try {
    const superuser = new pg.Client({ connectionString: container.getConnectionUri() });
    await superuser.connect();
    try {
      await superuser.query(await readFile(repoFile("docker/postgres-init/10-roles.sql"), "utf8"));
    } finally {
      await superuser.end();
    }

    const urlFor = (user: string, password: string): string =>
      `postgres://${user}:${password}@${container.getHost()}:${container.getPort()}/doc_chat`;
    const migratorUrl = urlFor("app_migrator", "migrator");
    await migrate(migratorUrl);
    return {
      migratorUrl,
      runtimeUrl: urlFor("app_runtime", "runtime"),
      stop: async () => {
        await container.stop();
      },
    };
  } catch (error) {
    await container.stop();
    throw error;
  }
}

/** Postgres with pgvector and nothing else: no roles, no migrations. `adminUrl` is a superuser (for role-bootstrap tests). */
export async function startBareDatabase(): Promise<{ adminUrl: string; stop(): Promise<void> }> {
  const container = await new PostgreSqlContainer(await composeImage("pgvector/pgvector"))
    .withDatabase("doc_chat")
    .withUsername("postgres")
    .withPassword("postgres")
    .start();
  return {
    adminUrl: container.getConnectionUri(),
    stop: async () => {
      await container.stop();
    },
  };
}

export async function startTestRedis(): Promise<{ url: string; stop(): Promise<void> }> {
  const container = await new RedisContainer(await composeImage("redis")).start();
  return {
    url: container.getConnectionUrl(),
    stop: async () => {
      await container.stop();
    },
  };
}

/** A new user (users and users_corpus rows); returns its id. */
export async function createTestUser(pool: Pool): Promise<string> {
  const id = randomUUID();
  await ensureUser(pool, id);
  return id;
}
