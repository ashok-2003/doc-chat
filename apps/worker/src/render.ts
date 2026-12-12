// The one-process entry for hosts that run a single service (Render's free plan): the website, the API and the ingest
// worker share one Node process, one pool, one Redis client, one S3 client, one spend guard, one tracer and one pg-boss.
// compose keeps the separate entries (apps/api/src/server.ts, ./main.ts).
//
// Boot order, every time:
//   1. ensureRoles   the two database roles and their grants, passwords from ROLE_PASSWORD_SEED (needs the admin URL)
//   2. migrate       as app_migrator
//   3. assertRuntimeRoleIsolated   refuse to serve if app_runtime could skip row-level security
//   4. the worker (pg-boss as the migrator role), then the API with the worker's enqueue, then listen on PORT
import { pathToFileURL } from "node:url";
import { createApp } from "@doc-chat/api/app";
import { createS3Store } from "@doc-chat/api/object-store";
import { BACKGROUND_RETRY, createProviders, createSpendGuard, createTracer } from "@doc-chat/ai";
import { assertRuntimeRoleIsolated, createPool, ensureRoles, migrate, withBootLock } from "@doc-chat/db";
import { LIMITS } from "@doc-chat/shared";
import { Redis } from "ioredis";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { pino, type Logger } from "pino";
import { startWorker } from "./boss.js";
import { pgCode } from "./errors.js";
import { renderConfig, RenderConfigError, type RenderConfig } from "./render-config.js";

/**
 * Stops accepting connections, closes idle ones, and after `graceMs` cuts the rest (an answer stream can stay open for
 * minutes; the worker and the pools must not wait for it until the platform kills the process).
 */
export async function closeServer(server: Server, graceMs = 10_000): Promise<void> {
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  server.closeIdleConnections();
  const timer = setTimeout(() => server.closeAllConnections(), graceMs);
  try {
    await closed;
  } finally {
    clearTimeout(timer);
  }
}

export type RunningRender = { port: number; stop(): Promise<void> };

export async function startRender(config: RenderConfig, log: Logger): Promise<RunningRender> {
  const closers: Array<() => Promise<unknown>> = [];
  const closeAll = async (): Promise<void> => {
    for (const close of closers.reverse()) await close();
    closers.length = 0;
  };
  try {
    // The old and the new instance of a deploy can boot side by side: roles, migrations and grants run one boot at a time.
    const urls = await withBootLock(config.adminUrl, async () => {
      const roles = await ensureRoles(config.adminUrl, config.seed);
      log.info("database roles ready");
      await migrate(roles.migratorUrl);
      log.info("migrations applied");
      return roles;
    });
    await assertRuntimeRoleIsolated(urls.runtimeUrl);

    const api = config.apiConfig(urls);
    const pool = createPool(urls.runtimeUrl);
    closers.push(() => pool.end());
    // An idle client dying (database restart) emits "error" on the pool; unhandled, it would crash the process.
    pool.on("error", (error) => log.error({ errName: error.name, errCode: pgCode(error) }, "database pool error"));
    const redis = new Redis(api.REDIS_URL);
    closers.push(() => redis.quit());
    const tracer = createTracer(process.env, { onError: (errName) => log.warn({ errName }, "tracing error") });
    closers.push(() => tracer.shutdown());
    const store = createS3Store(api);
    const spend = createSpendGuard(redis);

    const worker = await startWorker({
      migratorUrl: urls.migratorUrl,
      log: (event, fields) => log.info(fields, event),
      deps: {
        pool,
        store,
        // Nobody is waiting on an ingest: honour the provider's retryDelay, as the separate worker does.
        ai: (onUsage) => createProviders(api, onUsage, BACKGROUND_RETRY),
        tier: api.GEMINI_TIER,
        spend,
        tracer,
      },
    });
    closers.push(() => worker.stop());

    const app = createApp(
      {
        pool,
        redis,
        enqueue: worker.enqueue,
        store,
        ai: (onUsage) => createProviders(api, onUsage),
        spend,
        config: api,
        tracer,
      },
      log,
      { staticDir: config.staticDir },
    );
    const server = await new Promise<Server>((resolve, reject) => {
      const s = app.listen(config.port, () => resolve(s));
      s.once("error", reject);
    });
    closers.push(() => closeServer(server));
    // As in apps/api/src/server.ts: longer than the upload body deadline, so that one decides first.
    server.requestTimeout = LIMITS.http.requestTimeoutMs;
    server.headersTimeout = LIMITS.http.headersTimeoutMs;
    const port = (server.address() as AddressInfo).port;
    log.info({ port }, "listening");
    return { port, stop: closeAll };
  } catch (error) {
    await closeAll().catch(() => {});
    throw error;
  }
}

async function main(): Promise<void> {
  let config: RenderConfig;
  try {
    config = renderConfig(process.env);
  } catch (error) {
    console.error(error instanceof RenderConfigError ? error.message : "Invalid environment");
    process.exit(1);
  }
  const log = pino({ level: config.logLevel });
  let running: RunningRender;
  try {
    running = await startRender(config, log);
  } catch (error) {
    // The message can carry connection details or SQL text; only our own RoleBootstrapError messages are safe to print.
    const e = error as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown };
    const safe = e.name === "RoleBootstrapError" && typeof e.message === "string" ? e.message : "";
    // A failed migration arrives wrapped (drizzle's "Failed query"); the Postgres error is its cause. A server error's
    // code and message name an object or a privilege, never a password, so they are logged to make a boot failure fixable.
    const cause = e.cause as { code?: unknown; message?: unknown; severity?: unknown } | undefined;
    const pgError = typeof cause?.code === "string" && typeof cause.severity === "string" ? cause : undefined;
    log.error(
      {
        errName: String(e.name),
        errCode: typeof e.code === "string" ? e.code : pgError ? String(pgError.code) : undefined,
        ...(pgError && { pgMessage: String(pgError.message).replace(/\w+:\/\/[^@\s]*@/g, "<redacted>@") }),
      },
      `boot failed ${safe}`.trim(),
    );
    process.exit(1);
  }
  let closing = false;
  const shutdown = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    log.info("shutting down");
    await running.stop();
  };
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
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
