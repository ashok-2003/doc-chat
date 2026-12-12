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
