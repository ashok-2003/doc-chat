import { BACKGROUND_RETRY, createProviders, createSpendGuard, createTracer } from "@doc-chat/ai";
import { withoutEmpty } from "@doc-chat/api/env";
import { createS3Store } from "@doc-chat/api/object-store";
import { createPool } from "@doc-chat/db";
import { Redis } from "ioredis";
import { pino } from "pino";
import { z } from "zod";
import { startWorker } from "./boss.js";
import { pgCode } from "./errors.js";

const Base = z.object({
  NODE_ENV: z.string().default("development"),
  DATABASE_URL_RUNTIME: z.string().min(1),
  DATABASE_URL_MIGRATOR: z.string().min(1),
  REDIS_URL: z.string().min(1),
  S3_ENDPOINT: z.string().min(1),
  S3_REGION: z.string().min(1),
  S3_BUCKET: z.string().min(1),
  S3_ACCESS_KEY_ID: z.string().min(1),
  S3_SECRET_ACCESS_KEY: z.string().min(1),
  AI_PROVIDER: z.enum(["gemini", "fake"]),
  GEMINI_API_KEY: z.string().min(1).optional(),
  VOYAGE_API_KEY: z.string().min(1).optional(),
  /** "free": Google's free Gemini tier (Flash-Lite reads pages; a per-day quota pauses ingests until it resets). */
  GEMINI_TIER: z.enum(["free", "paid"]).default("paid"),
  LOG_LEVEL: z.string().default("info"),
});
const ConfigSchema = Base.superRefine((env, ctx) => {
  if (env.AI_PROVIDER === "fake" && env.NODE_ENV === "production")
    ctx.addIssue({ code: "custom", path: ["AI_PROVIDER"], message: "fake is not allowed in production" });
  if (env.AI_PROVIDER !== "gemini") return;
  for (const key of ["GEMINI_API_KEY", "VOYAGE_API_KEY"] as const) {
    if (!env[key]) ctx.addIssue({ code: "custom", path: [key], message: "required when AI_PROVIDER is gemini" });
  }
});

/** Parses the environment. A failure names the variables at fault and never prints their values. */
function loadConfig(env: NodeJS.ProcessEnv = process.env): z.infer<typeof ConfigSchema> {
  const parsed = ConfigSchema.safeParse(withoutEmpty(env));
  if (parsed.success) return parsed.data;
  const names = [...new Set(parsed.error.issues.map((issue) => issue.path.join(".")))];
  console.error(`Invalid or missing environment variables: ${names.join(", ")}`);
  process.exit(1);
}

const config = loadConfig();
const log = pino({ level: config.LOG_LEVEL });

const pool = createPool(config.DATABASE_URL_RUNTIME);
const redis = new Redis(config.REDIS_URL);
pool.on("error", (error) => log.error({ errName: error.name, errCode: pgCode(error) }, "database pool error"));

const tracer = createTracer(process.env, { onError: (errName) => log.warn({ errName }, "tracing error") });

const worker = await startWorker({
  migratorUrl: config.DATABASE_URL_MIGRATOR,
  log: (event, fields) => log.info(fields, event),
  deps: {
    pool,
    store: createS3Store(config),
    // Nobody is waiting on an ingest: honour the provider's retryDelay (up to 90 s a wait, about 6 attempts).
    ai: (onUsage) => createProviders(config, onUsage, BACKGROUND_RETRY),
    tier: config.GEMINI_TIER,
    spend: createSpendGuard(redis),
    tracer,
  },
});
log.info("worker started");

let closing = false;
async function shutdown(): Promise<void> {
  if (closing) return;
  closing = true;
  log.info("shutting down");
  await worker.stop();
  await tracer.shutdown();
  await pool.end();
  await redis.quit();
}
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    shutdown().then(
      () => process.exit(0),
      (error: unknown) => {
        log.error({ errName: error instanceof Error ? error.name : "unknown" }, "shutdown failed");
        process.exit(1);
      },
    );
  });
}
