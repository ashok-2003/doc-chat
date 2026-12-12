import { createPool } from "@doc-chat/db";
import { createSpendGuard, createFakeProviders } from "@doc-chat/ai";
import type express from "express";
import { Redis } from "ioredis";
import { pino, type Logger } from "pino";
import { inject } from "vitest";
import { createApp } from "../src/app.js";
import type { AppDeps } from "../src/deps.js";
import type { ApiConfig } from "../src/config.js";
import { createMemoryStore } from "../src/object-store.js";

let clientCounter = 0;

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
  CLIENT_IP_HEADER: "x-real-ip",
  AI_PROVIDER: "fake",
  GEMINI_TIER: "paid",
  ...over,
});

/**
 * The app on the test database and Redis, with the memory store and fake AI. `o` overrides any dependency
 * (e.g. `ai`, `store`, `upload`); logging goes nowhere unless `o.log` is given. Call close() in afterAll.
 */
export function buildTestApp(
  over: Partial<ApiConfig> = {},
  o: Partial<AppDeps> & { log?: Logger; staticDir?: string } = {},
) {
  const { log, staticDir, ...deps } = o;
  const pool = createPool(inject("runtimeUrl"), 5);
  const redis = new Redis(inject("redisUrl"));
  const app = createApp(
    {
      pool,
      redis,
      enqueue: async () => {},
      store: createMemoryStore(),
      ai: (onUsage) => createFakeProviders({ onUsage }),
      spend: createSpendGuard(redis),
      config: testConfig(over),
      ...deps,
    },
    log ?? pino({ level: "silent" }),
    staticDir ? { staticDir } : undefined,
  );
  // Tests make hundreds of users from one machine; without this they would all share one client IP and hit the
  // per-IP limits. A request that names no client IP (X-Real-IP) gets a fresh one.
  const target = app as unknown as { handle: (...a: unknown[]) => void };
  const handle = target.handle.bind(app);
  target.handle = ((req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (!req.headers["x-real-ip"]) {
      const n = ++clientCounter;
      req.headers["x-real-ip"] = `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`;
    }
    handle(req, res, next);
  }) as typeof target.handle;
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
