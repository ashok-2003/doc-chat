import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";

const valid = {
  DATABASE_URL_RUNTIME: "postgres://u:db-secret-value@h/db",
  REDIS_URL: "redis://h:6379",
  S3_ENDPOINT: "http://h:9000",
  S3_REGION: "us-east-1",
  S3_BUCKET: "b",
  S3_ACCESS_KEY_ID: "key-id-value",
  S3_SECRET_ACCESS_KEY: "s3-secret-value",
  COOKIE_SECRET: "c".repeat(32),
  APP_ORIGIN: "https://app.example",
  AI_PROVIDER: "fake",
};

/** Runs loadConfig; returns what it printed if it tried to exit. */
function failure(env: Record<string, string>): string {
  const printed: string[] = [];
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void printed.push(a.join(" ")));
  vi.spyOn(process, "exit").mockImplementation((() => {
    throw new Error("exit");
  }) as never);
  expect(() => loadConfig(env as NodeJS.ProcessEnv)).toThrow("exit");
  expect(process.exit).toHaveBeenCalledWith(1);
  return printed.join("\n");
}
afterEach(() => vi.restoreAllMocks());

describe("loadConfig", () => {
  it("accepts a full fake-provider config and applies defaults", () => {
    const c = loadConfig(valid as NodeJS.ProcessEnv);
    expect(c.PORT).toBe(4000);
    expect(c.NODE_ENV).toBe("development");
    expect(c.DATABASE_URL_MIGRATOR).toBeUndefined();
  });

  it("GEMINI_TIER is paid unless set to free; anything else is refused", () => {
    expect(loadConfig(valid as NodeJS.ProcessEnv).GEMINI_TIER).toBe("paid");
    expect(loadConfig({ ...valid, GEMINI_TIER: "" } as NodeJS.ProcessEnv).GEMINI_TIER).toBe("paid");
    expect(loadConfig({ ...valid, GEMINI_TIER: "free" } as NodeJS.ProcessEnv).GEMINI_TIER).toBe("free");
    expect(failure({ ...valid, GEMINI_TIER: "gold" })).toContain("GEMINI_TIER");
  });

  it("a missing variable exits 1, naming only the variable, never a value", () => {
    const rest: Record<string, string> = { ...valid };
    delete rest.REDIS_URL;
    const out = failure(rest);
    expect(out).toContain("REDIS_URL");
    for (const secret of ["db-secret-value", "s3-secret-value", "key-id-value", "c".repeat(32)])
      expect(out).not.toContain(secret);
  });

  it("a rejected value is named but not printed", () => {
    const out = failure({ ...valid, COOKIE_SECRET: "too-short-secret" });
    expect(out).toContain("COOKIE_SECRET");
    expect(out).not.toContain("too-short-secret");
  });

  it("gemini and voyage keys are required only for AI_PROVIDER=gemini", () => {
    expect(() => loadConfig({ ...valid, AI_PROVIDER: "fake" } as NodeJS.ProcessEnv)).not.toThrow();
    const out = failure({ ...valid, AI_PROVIDER: "gemini" });
    expect(out).toContain("GEMINI_API_KEY");
    expect(out).toContain("VOYAGE_API_KEY");
    const ok = loadConfig({
      ...valid,
      AI_PROVIDER: "gemini",
      GEMINI_API_KEY: "g",
      VOYAGE_API_KEY: "v",
    } as NodeJS.ProcessEnv);
    expect(ok.AI_PROVIDER).toBe("gemini");
  });

  it("treats empty optional variables as unset", () => {
    const c = loadConfig({ ...valid, GEMINI_API_KEY: "", VOYAGE_API_KEY: "" } as NodeJS.ProcessEnv);
    expect(c.GEMINI_API_KEY).toBeUndefined();
    expect(failure({ ...valid, AI_PROVIDER: "gemini", GEMINI_API_KEY: "", VOYAGE_API_KEY: "v" })).toContain(
      "GEMINI_API_KEY",
    );
  });

  it("refuses the fake provider when NODE_ENV is production", () => {
    expect(failure({ ...valid, NODE_ENV: "production" })).toContain("AI_PROVIDER");
    const real = { ...valid, NODE_ENV: "production", AI_PROVIDER: "gemini", GEMINI_API_KEY: "g", VOYAGE_API_KEY: "v" };
    expect(loadConfig(real as NodeJS.ProcessEnv).NODE_ENV).toBe("production");
  });

  it("rejects an unknown AI_PROVIDER", () => {
    expect(failure({ ...valid, AI_PROVIDER: "openai" })).toContain("AI_PROVIDER");
  });

  it("normalises APP_ORIGIN to a bare origin", () => {
    expect(loadConfig({ ...valid, APP_ORIGIN: "https://app.example/" } as NodeJS.ProcessEnv).APP_ORIGIN).toBe(
      "https://app.example",
    );
    expect(loadConfig({ ...valid, APP_ORIGIN: "http://localhost:3000/x" } as NodeJS.ProcessEnv).APP_ORIGIN).toBe(
      "http://localhost:3000",
    );
    expect(failure({ ...valid, APP_ORIGIN: "not a url" })).toContain("APP_ORIGIN");
  });
});
