import { createProviders, createSpendGuard, createTracer } from "@doc-chat/ai";
import { createPool, migrate } from "@doc-chat/db";
import { Redis } from "ioredis";
import { pino } from "pino";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createS3Store } from "./object-store.js";
import { startQueue } from "./queue.js";

const config = loadConfig();
const log = pino({ level: process.env.LOG_LEVEL ?? "info" });

if (config.DATABASE_URL_MIGRATOR) await migrate(config.DATABASE_URL_MIGRATOR);

const pool = createPool(config.DATABASE_URL_RUNTIME);
const redis = new Redis(config.REDIS_URL);
// An idle client dying (database restart, failover) emits "error" on the pool; unhandled, it would crash the process.
// Log the error's name and code only: messages can carry SQL text.
const errorFields = (error: unknown) => {
  const e = error as { name?: unknown; code?: unknown } | null;
  return {
    errName: typeof e?.name === "string" ? e.name : "unknown",
    errCode: typeof e?.code === "string" ? e.code : undefined,
  };
};
pool.on("error", (error) => log.error(errorFields(error), "database pool error"));
const queue = await startQueue(config.DATABASE_URL_RUNTIME, (error) => log.error(errorFields(error), "queue error"));

// Without Langfuse keys this is a no-op tracer. A tracing failure is logged by error name only and never reaches a request.
const tracer = createTracer(process.env, { onError: (errName) => log.warn({ errName }, "tracing error") });

const app = createApp(
  {
    pool,
    redis,
    enqueue: queue.enqueue,
    store: createS3Store(config),
    ai: (onUsage) => createProviders(config, onUsage),
    spend: createSpendGuard(redis),
    config,
    tracer,
  },
  log,
);

const server = app.listen(config.PORT, () => log.info({ port: config.PORT }, "api listening"));
// Explicit rather than Node's defaults: a whole request (a 25 MB upload included) must finish within 120 s, and the
// headers within 30 s, so a slow client cannot hold a connection open. The upload route has its own 60 s body deadline.
server.requestTimeout = 120_000;
server.headersTimeout = 30_000;

let closing = false;
async function shutdown(): Promise<void> {
  if (closing) return;
  closing = true;
  log.info("shutting down");
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await queue.stop();
  await tracer.shutdown();
  await pool.end();
  await redis.quit();
}
process.on("SIGTERM", () => {
  shutdown().then(
    () => process.exit(0),
    (error: unknown) => {
      log.error({ errName: error instanceof Error ? error.name : "unknown" }, "shutdown failed");
      process.exit(1);
    },
  );
});
