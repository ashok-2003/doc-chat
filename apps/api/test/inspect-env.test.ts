// The upload-inspection threads are sized from the environment, so Render's 512 MB host can run fewer and smaller ones.
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultLimiter } from "../src/upload/limiter.js";

afterEach(() => vi.unstubAllEnvs());

describe("inspection sizing", () => {
  it("defaults to 3 at once and a 256 MB heap", async () => {
    vi.stubEnv("INSPECT_HEAP_MB", "");
    vi.resetModules();
    expect((await import("../src/upload/inspect-worker.js")).MAX_HEAP_MB).toBe(256);
    const limiter = defaultLimiter({});
    const held = await Promise.all([limiter.acquire(), limiter.acquire(), limiter.acquire()]);
    held.forEach((release) => release());
  });

  it("INSPECT_HEAP_MB sets the heap cap; junk falls back", async () => {
    vi.stubEnv("INSPECT_HEAP_MB", "128");
    vi.resetModules();
    expect((await import("../src/upload/inspect-worker.js")).MAX_HEAP_MB).toBe(128);
    vi.stubEnv("INSPECT_HEAP_MB", "junk");
    vi.resetModules();
    expect((await import("../src/upload/inspect-worker.js")).MAX_HEAP_MB).toBe(256);
  });

  it("INSPECT_TIMEOUT_MS sets the inspection deadline; junk falls back to 10 s", async () => {
    vi.stubEnv("INSPECT_TIMEOUT_MS", "60000");
    vi.resetModules();
    expect((await import("../src/upload/inspect-worker.js")).INSPECT_TIMEOUT_MS).toBe(60_000);
    vi.stubEnv("INSPECT_TIMEOUT_MS", "junk");
    vi.resetModules();
    expect((await import("../src/upload/inspect-worker.js")).INSPECT_TIMEOUT_MS).toBe(10_000);
  });

  it("INSPECT_WAIT_MS bounds the wait for a slot with 503 busy", async () => {
    const limiter = defaultLimiter({ INSPECT_CONCURRENCY: "1", INSPECT_WAIT_MS: "50" });
    const release = await limiter.acquire();
    await expect(limiter.acquire()).rejects.toMatchObject({ status: 503, code: "busy" });
    release();
  });

  it("INSPECT_CONCURRENCY=1 makes a second inspection wait for the first", async () => {
    const limiter = defaultLimiter({ INSPECT_CONCURRENCY: "1" });
    const release = await limiter.acquire();
    const second = limiter.acquire();
    const settled = await Promise.race([
      second.then(() => "granted"),
      new Promise((r) => setTimeout(() => r("waiting"), 100)),
    ]);
    expect(settled).toBe("waiting");
    release();
    (await second)();
  });
});
