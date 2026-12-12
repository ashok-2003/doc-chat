import { describe, expect, it, vi } from "vitest";
import {
  createRecordingTracer,
  createTracer,
  noopTracer,
  UnsafeAttributeError,
  MAX_ATTR_STRING,
} from "../src/trace.js";

describe("createTracer", () => {
  it("is a no-op without keys: no network call, the callback still runs", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const tracer = createTracer({});
    const out = await tracer.trace("question", { userId: "u1" }, (t) => t.span("rewrite", async () => 42));
    await tracer.flush();
    await tracer.shutdown();
    expect(out).toBe(42);
    expect(fetchSpy).not.toHaveBeenCalled();
    // one key is not enough, and empty strings count as unset
    expect(
      await createTracer({ LANGFUSE_PUBLIC_KEY: "pk", LANGFUSE_SECRET_KEY: "" }).trace("upload", {}, async () => 1),
    ).toBe(1);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("builds a Langfuse tracer with keys and never throws from flush or shutdown", async () => {
    const tracer = createTracer({
      LANGFUSE_PUBLIC_KEY: "pk-lf-test",
      LANGFUSE_SECRET_KEY: "sk-lf-test",
      LANGFUSE_BASE_URL: "http://127.0.0.1:9",
    });
    const out = await tracer.trace("upload", { versionId: "v1" }, async (t) => t.span("validate", async () => "ok"));
    expect(out).toBe("ok");
    await expect(tracer.shutdown()).resolves.toBeUndefined(); // the unreachable endpoint is swallowed
  });
});

describe("attribute guard", () => {
  it("refuses string attributes longer than 64 chars (throws outside production)", async () => {
    const tracer = createRecordingTracer({ strict: true });
    const text = "a".repeat(MAX_ATTR_STRING + 1);
    await expect(tracer.trace("question", { q: text }, async () => 1)).rejects.toThrow(UnsafeAttributeError);
    await expect(tracer.trace("question", {}, async (t) => t.set({ q: text }))).rejects.toThrow(UnsafeAttributeError);
    expect(() => noopTracer({ strict: true }).trace("question", { q: text }, async () => 1)).toThrow(
      UnsafeAttributeError,
    );
    await tracer.trace("question", { ok: "a".repeat(MAX_ATTR_STRING) }, async () => 1);
  });

  it("refuses prose even when short, and non-finite numbers and non-number arrays", async () => {
    const tracer = createRecordingTracer({ strict: true });
    for (const bad of ["what is the fee", "", Number.NaN, ["x"] as unknown as number[]]) {
      await expect(tracer.trace("question", { v: bad }, async () => 1)).rejects.toThrow(UnsafeAttributeError);
    }
    await tracer.trace("question", { a: "answered", b: 1.5, c: true, d: null, e: [0.1, 2] }, async () => 1);
  });

  it("in production drops the bad attribute, counts it, and keeps the good ones", async () => {
    const errors: string[] = [];
    const tracer = createRecordingTracer({ strict: false, onError: (n) => errors.push(n) });
    await tracer.trace("question", { good: 1, bad: "x".repeat(100) }, async (t) => {
      t.set({ alsoBad: "has spaces in it" });
    });
    expect(tracer.dropped()).toBe(2);
    expect(errors).toEqual(["UnsafeAttributeError", "UnsafeAttributeError"]);
    const [root] = tracer.spans();
    expect(JSON.stringify(root!.attributes)).not.toContain("xxxx");
    expect(root!.attributes["langfuse.observation.metadata.good"]).toBe(1);
  });
});

describe("spans", () => {
  it("records nested spans with attributes, arrays as JSON, and error names only", async () => {
    const tracer = createRecordingTracer({ strict: true });
    await expect(
      tracer.trace("question", { userId: "u1", firstTurn: true }, async (t) => {
        await t.span("retrieval", async (s) => {
          s.set({ fused: 12, rerankScores: [0.9, 0.4], fallback: false });
          await s.span("rerank", async (r) => r.set({ kept: 2 }));
        });
        await t.span("generation", async () => {
          throw new Error("secret text in a message");
        });
      }),
    ).rejects.toThrow("secret text");
    const spans = tracer.spans();
    const byName = Object.fromEntries(spans.map((s) => [s.name, s]));
    expect(Object.keys(byName).sort()).toEqual(["generation", "question", "rerank", "retrieval"]);
    expect(byName.retrieval!.parent).toBe(byName.question!.id);
    expect(byName.rerank!.parent).toBe(byName.retrieval!.id);
    expect(byName.retrieval!.attributes["langfuse.observation.metadata.rerankScores"]).toBe("[0.9,0.4]");
    expect(byName.generation!.attributes["langfuse.observation.metadata.errName"]).toBe("Error");
    expect(JSON.stringify(spans)).not.toContain("secret text");
  });

  it("swallows exporter and processor errors", async () => {
    const errors: string[] = [];
    const { createTracerWithProcessor } = await import("../src/trace.js");
    const broken = {
      onStart() {
        throw new TypeError("boom");
      },
      onEnd() {
        throw new RangeError("boom");
      },
      forceFlush: () => Promise.reject(new Error("down")),
      shutdown: () => Promise.reject(new Error("down")),
    };
    const tracer = createTracerWithProcessor(broken, { onError: (n) => errors.push(n) });
    expect(await tracer.trace("upload", {}, async (t) => t.span("x", async () => 7))).toBe(7);
    await tracer.flush();
    await tracer.shutdown();
    expect(errors).toContain("TypeError");
    expect(errors).toContain("RangeError");
  });
});
