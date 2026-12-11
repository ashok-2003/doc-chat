import { createPool } from "@doc-chat/db";
import { createSpendGuard, createFakeProviders } from "@doc-chat/ai";
import { Redis } from "ioredis";
import { pino, type Logger } from "pino";
import { inject } from "vitest";
import { createApp } from "../src/app.js";
import type { ApiConfig } from "../src/config.js";
import type { AiFactory } from "../src/deps.js";
import { createMemoryStore } from "../src/object-store.js";

export const APP_ORIGIN = "https://app.example";

export const testConfig = (over: Partial<ApiConfig> = {}): ApiConfig => ({
  NODE_ENV: "test",
  PORT: 4000,
  DATABASE_URL_RUNTIME: inject("runtimeUrl"),
  REDIS_URL: inject("redisUrl"),
  S3_ENDPOINT: "http://127.0.0.1:1",
  S3_REGION: "us-east-1",
  S3_BUCKET: "unused",
  S3_ACCESS_KEY_ID: "unused",
  S3_SECRET_ACCESS_KEY: "unused",
  COOKIE_SECRET: "test-cookie-secret-test-cookie-secret",
  APP_ORIGIN,
  AI_PROVIDER: "fake",
  ...over,
});

/**
 * The app on the test database and Redis, with the memory store and fake AI (or `o.ai`), logging nowhere unless
 * `o.log` is given. Call close() in afterAll.
 */
export function buildTestApp(over: Partial<ApiConfig> = {}, o: { ai?: AiFactory; log?: Logger } = {}) {
  const pool = createPool(inject("runtimeUrl"), 5);
  const redis = new Redis(inject("redisUrl"));
  const app = createApp(
    {
      pool,
      redis,
      enqueue: async () => {},
      store: createMemoryStore(),
      ai: o.ai ?? ((onUsage) => createFakeProviders({ onUsage })),
      spend: createSpendGuard(redis),
      config: testConfig(over),
    },
    o.log ?? pino({ level: "silent" }),
  );
  return {
    app,
    pool,
    redis,
    close: async () => {
      await pool.end();
      redis.disconnect();
    },
  };
}
