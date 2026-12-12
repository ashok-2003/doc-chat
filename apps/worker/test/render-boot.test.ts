// The one-process entry: its configuration, the env knobs it adds, and a real boot (roles, migrations, the role guard,
// worker, API and static site) on a bare Postgres and a Redis of its own.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { join } from "node:path";
import { startBareDatabase, startTestRedis } from "@doc-chat/db/testing";
import pg from "pg";
import { pino } from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_PDF_LIMITS, pdfLimitsFromEnv } from "../src/pdf-isolate.js";
import { ingestConcurrency } from "../src/boss.js";
import { RenderConfigError, renderConfig } from "../src/render-config.js";
import { startRender } from "../src/render.js";

const SEED = "render-test-seed-".padEnd(32, "x");
const good: NodeJS.ProcessEnv = {
  NODE_ENV: "production",
  DATABASE_URL: "postgres://admin:adminpw@db.internal:5432/app",
  ROLE_PASSWORD_SEED: SEED,
  REDIS_URL: "redis://kv.internal:6379",
  S3_ENDPOINT: "https://acct.r2.cloudflarestorage.com",
  S3_REGION: "auto",
  S3_BUCKET: "doc-chat-files",
  S3_ACCESS_KEY_ID: "key-id",
  S3_SECRET_ACCESS_KEY: "key-secret",
  COOKIE_SECRET: "c".repeat(40),
  AI_PROVIDER: "gemini",
  GEMINI_API_KEY: "gemini-key",
  VOYAGE_API_KEY: "voyage-key",
  APP_ORIGIN: "https://doc-chat.example",
};
const without = (...names: string[]) => Object.fromEntries(Object.entries(good).filter(([k]) => !names.includes(k)));

describe("renderConfig", () => {
  it("reads the admin URL, the seed, the port and the static directory (default /app/apps/web/out)", () => {
    const c = renderConfig({ ...good, PORT: "10000" });
    expect(c.adminUrl).toBe(good.DATABASE_URL);
    expect(c.seed).toBe(SEED);
    expect(c.port).toBe(10000);
    expect(c.staticDir).toBe("/app/apps/web/out");
    expect(renderConfig({ ...good, STATIC_DIR: "/srv/site" }).staticDir).toBe("/srv/site");
  });

  it("falls back to 4000 without PORT, like the API", () => {
    expect(renderConfig(good).port).toBe(4000);
  });

  it("APP_ORIGIN falls back to RENDER_EXTERNAL_URL, and an explicit APP_ORIGIN wins", () => {
    const onRender = renderConfig({
      ...without("APP_ORIGIN"),
      RENDER_EXTERNAL_URL: "https://doc-chat-abc.onrender.com",
    });
    expect(onRender.appOrigin).toBe("https://doc-chat-abc.onrender.com");
    expect(renderConfig({ ...good, RENDER_EXTERNAL_URL: "https://other.onrender.com" }).appOrigin).toBe(
      "https://doc-chat.example",
    );
  });

  it("names every missing variable and prints no value", () => {
    let error: unknown;
    try {
      renderConfig(without("DATABASE_URL", "ROLE_PASSWORD_SEED", "REDIS_URL", "APP_ORIGIN"));
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(RenderConfigError);
    const message = (error as Error).message;
    for (const name of ["DATABASE_URL", "ROLE_PASSWORD_SEED", "REDIS_URL", "APP_ORIGIN"])
      expect(message).toContain(name);
    for (const secret of [SEED, "adminpw", "key-secret", "gemini-key"]) expect(message).not.toContain(secret);
  });

  it("does not print a value that is present but invalid", () => {
    expect(() => renderConfig({ ...good, APP_ORIGIN: "not a url secret-value" })).toThrow(/APP_ORIGIN/);
    try {
      renderConfig({ ...good, APP_ORIGIN: "not a url secret-value" });
    } catch (e) {
      expect((e as Error).message).not.toContain("secret-value");
    }
  });

  it("builds the API config with the role URLs in place of the ones the platform cannot give", () => {
    const api = renderConfig(good).apiConfig({ migratorUrl: "postgres://m", runtimeUrl: "postgres://r" });
    expect(api.DATABASE_URL_RUNTIME).toBe("postgres://r");
    expect(api.DATABASE_URL_MIGRATOR).toBe("postgres://m");
    expect(api.APP_ORIGIN).toBe("https://doc-chat.example");
  });

  it("refuses the fake provider in production, like the API", () => {
    expect(() => renderConfig({ ...good, AI_PROVIDER: "fake" })).toThrow(/AI_PROVIDER/);
  });
});

describe("env knobs keep their defaults", () => {
  it("PDF_HEAP_MB: 512 unless set", () => {
    expect(DEFAULT_PDF_LIMITS).toEqual({ extractMs: 120_000, renderMs: 30_000, heapMb: 512 });
    expect(pdfLimitsFromEnv({}).heapMb).toBe(512);
    expect(pdfLimitsFromEnv({ PDF_HEAP_MB: "256" }).heapMb).toBe(256);
    expect(pdfLimitsFromEnv({ PDF_HEAP_MB: "junk" }).heapMb).toBe(512);
    expect(pdfLimitsFromEnv({ PDF_HEAP_MB: "0" }).heapMb).toBe(512);
  });
  it("INGEST_CONCURRENCY: 2 unless set", () => {
    expect(ingestConcurrency({})).toBe(2);
    expect(ingestConcurrency({ INGEST_CONCURRENCY: "1" })).toBe(1);
    expect(ingestConcurrency({ INGEST_CONCURRENCY: "-3" })).toBe(2);
  });
});

/** A port nothing listens on (the API's config does not accept 0). */
const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const s = createServer().listen(0, () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

const silent = pino({ level: "silent" });

describe("startRender", () => {
  let admin: Awaited<ReturnType<typeof startBareDatabase>>;
  let redis: Awaited<ReturnType<typeof startTestRedis>>;
  const dir = mkdtempSync(join(tmpdir(), "render-site-"));
  mkdirSync(join(dir, "_next"), { recursive: true });
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>Doc Chat</title>");

  beforeAll(async () => {
    [admin, redis] = await Promise.all([startBareDatabase(), startTestRedis()]);
  }, 180_000);
  afterAll(async () => {
    await Promise.all([admin?.stop(), redis?.stop()]);
    rmSync(dir, { recursive: true, force: true });
  });

  const env = async (): Promise<NodeJS.ProcessEnv> => ({
    ...good,
    NODE_ENV: "test",
    AI_PROVIDER: "fake",
    DATABASE_URL: admin.adminUrl,
    REDIS_URL: redis.url,
    S3_ENDPOINT: "http://127.0.0.1:1",
    PORT: String(await freePort()),
    STATIC_DIR: dir,
    LOG_LEVEL: "silent",
  });

  it("bootstraps roles, migrates, serves the site and the API, and shuts down cleanly", async () => {
    const running = await startRender(renderConfig(await env()), silent);
    try {
      const base = `http://127.0.0.1:${running.port}`;
      expect((await fetch(`${base}/api/health`)).status).toBe(200);
      const page = await fetch(`${base}/`);
      expect(page.status).toBe(200);
      expect(page.headers.get("content-security-policy")).toContain("default-src 'self'");
      expect((await fetch(`${base}/api/nope`)).headers.get("content-type")).toMatch(/json/);
      // the API reads and writes users as the runtime role
      expect((await fetch(`${base}/api/me`)).status).toBe(200);
      // the queue is the worker's: one pg-boss in the process
      const client = new pg.Client({ connectionString: admin.adminUrl });
      await client.connect();
      const { rows } = await client.query("select count(*)::int as n from pgboss.queue");
      await client.end();
      expect(rows[0].n).toBeGreaterThanOrEqual(2);
    } finally {
      await running.stop();
    }
  }, 120_000);

  it("refuses to start when the runtime role could skip row-level security", async () => {
    const first = await startRender(renderConfig(await env()), silent);
    await first.stop();
    const client = new pg.Client({ connectionString: admin.adminUrl });
    await client.connect();
    try {
      // Roles are re-created by ensureRoles, but a table owned by the runtime role survives a reboot.
      await client.query("create table public.owned_by_runtime (id int)");
      await client.query("alter table public.owned_by_runtime owner to app_runtime");
      await expect(startRender(renderConfig(await env()), silent)).rejects.toThrow(/row-level security/);
    } finally {
      await client.query("drop table public.owned_by_runtime");
      await client.end();
    }
  }, 120_000);
});
