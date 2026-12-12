// Layered rate limits: the primitives on a fake clock, then the middleware over HTTP (each test uses its own client IP
// via X-Forwarded-For, since trust proxy is 1, so windows never leak between tests).
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createFakeProviders } from "@doc-chat/ai";
import { LIMITS, UsageDtoSchema } from "@doc-chat/shared";
import { Redis } from "ioredis";
import request from "supertest";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { inject } from "vitest";
import { EventEmitter } from "node:events";
import pino from "pino";
import { acquireSlot } from "../src/limits/concurrency.js";
import { createLimits } from "../src/limits/middleware.js";
import { slidingWindow } from "../src/limits/sliding-window.js";
import { tokenBucket } from "../src/limits/token-bucket.js";
import { buildTestApp } from "./helpers.js";
import { seedDocument, TERMINATION } from "./seed.js";

let counter = 0;
const nextIp = () => `10.21.${Math.floor(++counter / 250)}.${counter % 250}`;
const cookieOf = (r: request.Response): string => String(r.headers["set-cookie"]?.[0]).split(";")[0]!;

describe("primitives", () => {
  const redis = new Redis(inject("redisUrl"));
  afterAll(() => redis.disconnect());
  const key = (n: string) => `test:t21:${n}:${Math.random()}`;

  it("sliding window allows max per window, then reports when the oldest call leaves", async () => {
    const k = key("sw");
    for (let i = 0; i < 3; i++)
      expect(await slidingWindow(redis, k, 3, 60, 1_000_000 + i * 1000)).toMatchObject({ ok: true, used: i + 1 });
    const refused = await slidingWindow(redis, k, 3, 60, 1_010_000);
    expect(refused).toEqual({ ok: false, retryAfter: 50, used: 3 });
    expect((await slidingWindow(redis, k, 3, 60, 1_060_000)).ok).toBe(true);
  });

  it("token bucket gives a burst, then one token per refill", async () => {
    const k = key("tb");
    for (let i = 0; i < 5; i++) expect((await tokenBucket(redis, k, 5, 15, 5_000_000)).ok).toBe(true);
    expect(await tokenBucket(redis, k, 5, 15, 5_000_000)).toEqual({ ok: false, retryAfter: 15 });
    expect(await tokenBucket(redis, k, 5, 15, 5_005_000)).toEqual({ ok: false, retryAfter: 10 });
    expect((await tokenBucket(redis, k, 5, 15, 5_015_000)).ok).toBe(true);
    expect((await tokenBucket(redis, k, 5, 15, 5_015_000)).ok).toBe(false);
  });

  it("a slot is exclusive, released once, and frees itself after its ttl", async () => {
    const k = key("slot");
    const release = await acquireSlot(redis, k, 1, 120, 1_000);
    expect(release).not.toBeNull();
    expect(await acquireSlot(redis, k, 1, 120, 2_000)).toBeNull();
    await release!();
    await release!();
    const again = await acquireSlot(redis, k, 1, 120, 3_000);
    expect(again).not.toBeNull();
    expect(await acquireSlot(redis, k, 1, 120, 4_000)).toBeNull();
    expect(await acquireSlot(redis, k, 1, 120, 3_000 + 121_000)).not.toBeNull(); // the leaked one expired
  });
});

describe("ask slot", () => {
  const redis = new Redis(inject("redisUrl"));
  afterAll(() => redis.disconnect());

  it("is freed when the client left while the slot was being taken", async () => {
    const userId = `slot-leak-${Math.random()}`;
    let leaveNow!: () => void;
    // A slow acquire: the "client" disconnects (close already fired) before acquireSlot returns.
    const slowAcquire: typeof acquireSlot = async (...args) => {
      const release = await acquireSlot(...args);
      await new Promise<void>((r) => (leaveNow = r));
      return release;
    };
    const limits = createLimits(redis, pino({ level: "silent" }), { acquire: slowAcquire });
    const res = Object.assign(new EventEmitter(), { destroyed: false, writableEnded: false });
    const next = vi.fn();
    limits.ask({ userId } as never, res as never, next);
    await vi.waitFor(() => expect(leaveNow).toBeTypeOf("function"));
    res.destroyed = true;
    res.emit("close"); // fires before the listeners exist, so nothing hears it
    leaveNow();
    await vi.waitFor(() => expect(next).toHaveBeenCalled());
    await vi.waitFor(async () => expect(await redis.zcard(`slot:ask:${userId}`)).toBe(0));
  });
});

describe("limits over HTTP", () => {
  const { app, pool, close } = buildTestApp();
  afterAll(close);
  afterEach(() => vi.useRealTimers());

  it("the 21st upload in an hour gets 429 with Retry-After", async () => {
    const ip = nextIp();
    const me = await request(app).get("/api/me").set("X-Forwarded-For", ip);
    const cookie = cookieOf(me);
    const post = () => request(app).post("/api/documents").set("X-Forwarded-For", ip).set("Cookie", cookie);
    // An empty body is refused by the route (400), but still counts as an upload attempt.
    for (let i = 0; i < LIMITS.user.uploadsPerHour; i++) expect((await post().send({})).status).not.toBe(429);
    const r = await post().send({});
    expect(r.status).toBe(429);
    expect(Number(r.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    expect(r.body.code).toBe("rate_limited");
    expect(r.body.retryAfterSeconds).toBe(Number(r.headers["retry-after"]));
    expect(r.body.message).toMatch(/^Too many uploads\. Try again in \d+ s\.$/);
    // Listing documents is not an upload.
    expect((await request(app).get("/api/documents").set("X-Forwarded-For", ip).set("Cookie", cookie)).status).toBe(
      200,
    );
  });

  async function askSetup(ip: string, on = app) {
    const me = await request(on).get("/api/me").set("X-Forwarded-For", ip);
    const cookie = cookieOf(me);
    const c = await request(on).post("/api/conversations").set("Cookie", cookie).set("X-Forwarded-For", ip).send({});
    return { cookie, id: c.body.id as string, userId: me.body.userId as string };
  }
  const ask = (on: typeof app, ip: string, cookie: string, id: string) =>
    request(on)
      .post(`/api/conversations/${id}/ask`)
      .set("Cookie", cookie)
      .set("X-Forwarded-For", ip)
      .send({ question: "termination fee" });

  it("chat allows a burst of 5 then one every 15 s", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-12T10:00:00Z") });
    const ip = nextIp();
    const { cookie, id } = await askSetup(ip);
    for (let i = 0; i < LIMITS.chat.burst; i++) expect((await ask(app, ip, cookie, id)).status).toBe(200);
    const refused = await ask(app, ip, cookie, id);
    expect(refused.status).toBe(429);
    expect(refused.headers["retry-after"]).toBe("15");
    expect(refused.body.message).toBe("Too many questions. Try again in 15 s.");
    vi.advanceTimersByTime(14_000);
    expect((await ask(app, ip, cookie, id)).status).toBe(429);
    vi.advanceTimersByTime(1_000);
    expect((await ask(app, ip, cookie, id)).status).toBe(200);
  });

  describe("one answer at a time", () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = buildTestApp(
      {},
      {
        ai: (onUsage) => ({
          ...createFakeProviders({ onUsage }),
          generator: {
            async *streamAnswer(_p, signal) {
              yield '{"claims":[';
              await Promise.race([gate, new Promise((r) => signal.addEventListener("abort", r, { once: true }))]);
              signal.throwIfAborted();
              yield "]}";
            },
            answer: async () => "{}",
          },
        }),
      },
    );
    afterAll(async () => {
      release();
      await slow.close();
    });

    /** Starts an ask and resolves with its request once the first bytes of the stream arrive. */
    const startStream = (port: number, ip: string, cookie: string, id: string) =>
      new Promise<http.ClientRequest>((resolve, reject) => {
        const req = http.request(
          {
            port,
            method: "POST",
            path: `/api/conversations/${id}/ask`,
            headers: { "Content-Type": "application/json", Cookie: cookie, "X-Forwarded-For": ip },
          },
          (res) => {
            if (res.statusCode !== 200) return reject(new Error(`status ${res.statusCode}`));
            res.once("data", () => resolve(req));
          },
        );
        req.on("error", (e: NodeJS.ErrnoException) => {
          if (e.code !== "ECONNRESET") reject(e);
        });
        req.end(JSON.stringify({ question: "termination fee" }));
      });

    it("a second simultaneous answer is refused, and the stream lock is released on disconnect", async () => {
      const server = slow.app.listen(0);
      try {
        const { port } = server.address() as AddressInfo;
        const ip = nextIp();
        const { cookie, id, userId } = await askSetup(ip, slow.app);
        await seedDocument(slow.pool, userId, { title: "MSA", chunks: [{ content: TERMINATION, headingPath: [] }] });

        const first = await startStream(port, ip, cookie, id);
        const second = await ask(slow.app, ip, cookie, id);
        expect(second.status).toBe(429);
        expect(second.headers["retry-after"]).toBe(String(LIMITS.chat.streamRetrySeconds));
        expect(second.body.message).toMatch(/^Too many answers at once\. Try again in \d+ s\.$/);

        first.destroy(); // abort mid-stream: the lock must be free at once
        await vi.waitFor(
          async () => {
            const stream = await startStream(port, ip, cookie, id);
            stream.destroy();
          },
          { timeout: 3_000, interval: 50 },
        );
      } finally {
        await new Promise((r) => server.close(r));
      }
    });
  });

  it("the 21st new user from one IP in an hour is refused", async () => {
    const ip = nextIp();
    for (let i = 0; i < LIMITS.ip.newUsersPerHour; i++) {
      expect((await request(app).get("/api/me").set("X-Forwarded-For", ip)).status).toBe(200);
    }
    const r = await request(app).get("/api/me").set("X-Forwarded-For", ip);
    expect(r.status).toBe(429);
    expect(r.headers["set-cookie"]).toBeUndefined();
    expect(r.body.message).toMatch(/^Too many new visitors from this network\. Try again in \d+ s\.$/);
    // A returning visitor (valid cookie) from the same IP is not a new user.
    const other = await request(app).get("/api/me").set("X-Forwarded-For", nextIp());
    expect((await request(app).get("/api/me").set("X-Forwarded-For", ip).set("Cookie", cookieOf(other))).status).toBe(
      200,
    );
  });

  it("the per-user window refuses the 121st call in a minute; health is never limited", async () => {
    const ip = nextIp();
    const cookie = cookieOf(await request(app).get("/api/me").set("X-Forwarded-For", ip));
    const get = () => request(app).get("/api/documents").set("X-Forwarded-For", ip).set("Cookie", cookie);
    for (let i = 0; i < LIMITS.user.apiCallsPerMinute - 1; i++) expect((await get()).status).toBe(200);
    const r = await get();
    expect(r.status).toBe(429);
    expect(r.body.message).toMatch(/^Too many requests\./);
    for (let i = 0; i < 5; i++)
      expect((await request(app).get("/api/health").set("X-Forwarded-For", ip)).status).not.toBe(429);
  });

  it("usage reports counts against LIMITS", async () => {
    const ip = nextIp();
    const { cookie, userId } = await askSetup(ip);
    await seedDocument(pool, userId, { title: "MSA", chunks: [{ content: TERMINATION, headingPath: [] }] });
    const r = await request(app).get("/api/usage").set("Cookie", cookie).set("X-Forwarded-For", ip);
    expect(r.status).toBe(200);
    const usage = UsageDtoSchema.parse(r.body);
    expect(usage.documents).toEqual({ used: 1, max: LIMITS.user.maxDocuments });
    expect(usage.storageBytes.max).toBe(LIMITS.user.maxTotalBytes);
    expect(usage.uploadsThisHour).toEqual({ used: 0, max: LIMITS.user.uploadsPerHour });
    expect(usage.aiPagesToday).toEqual({ used: 0, max: LIMITS.user.aiPagesPerDay });
    expect(usage.chatTokensToday).toEqual({ used: 0, max: LIMITS.user.chatTokensPerDay });
    expect(typeof usage.chatBudgetOpen).toBe("boolean");
    expect(typeof usage.readingBudgetOpen).toBe("boolean");
    // An upload attempt shows in the hourly meter.
    await request(app).post("/api/documents").set("Cookie", cookie).set("X-Forwarded-For", ip).send({});
    const after = await request(app).get("/api/usage").set("Cookie", cookie).set("X-Forwarded-For", ip);
    expect(after.body.uploadsThisHour.used).toBe(1);
  });

  it("fails open when Redis is down", async () => {
    const dead = new Redis(inject("redisUrl"), { maxRetriesPerRequest: 0, enableOfflineQueue: false });
    dead.disconnect();
    const broken = buildTestApp({}, { redis: dead });
    try {
      const r = await request(broken.app).get("/api/me").set("X-Forwarded-For", nextIp());
      expect(r.status).toBe(200);
    } finally {
      await broken.close();
    }
  });
});
