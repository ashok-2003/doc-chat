import { RedisContainer } from "@testcontainers/redis";
import { Redis } from "ioredis";

/** Starts a throwaway Redis for one test file. Same major version as docker-compose.yml. */
export async function startRedis(): Promise<{ redis: Redis; stop: () => Promise<void> }> {
  const container = await new RedisContainer("redis:8-alpine").start();
  const redis = new Redis(container.getConnectionUrl());
  return {
    redis,
    stop: async () => {
      await redis.quit();
      await container.stop();
    },
  };
}
