import { describe, expect, it } from "vitest";
import {
  ApiErrorSchema,
  AskRequestSchema,
  ERROR_MESSAGES,
  ErrorCodeSchema,
  LIMITS,
  PROCESSING_STATUSES,
  RAG,
} from "../src/index.js";

describe("limits", () => {
  it("limits match the approved spec", () => {
    expect(LIMITS.file).toEqual({ maxBytes: 26_214_400, maxPages: 300 });
    expect(LIMITS.budget.readingUsdPerDay + LIMITS.budget.chatUsdPerDay).toBe(5);
    expect(RAG.finalK).toBe(8);
    expect(RAG.cacheTtlSeconds.queryEmbedding).toBe(604_800);
  });
  it("the servers' request timeout outlasts the longest upload body deadline", () => {
    expect(LIMITS.http.requestTimeoutMs).toBeGreaterThan(LIMITS.upload.receiveMaxMs);
    expect(LIMITS.upload.receiveMinMs).toBeLessThan(LIMITS.upload.receiveMaxMs);
  });
  it("has a message for every error code", () => {
    for (const code of ErrorCodeSchema.options) expect(ERROR_MESSAGES[code].length).toBeGreaterThan(0);
  });
  it("builds messages from LIMITS", () => {
    expect(ERROR_MESSAGES.quota_documents).toContain(String(LIMITS.user.maxDocuments));
    expect(ERROR_MESSAGES.quota_storage).toContain(`${LIMITS.user.maxTotalBytes / 1024 / 1024} MB`);
    expect(ERROR_MESSAGES.file_too_large).toContain(`${LIMITS.file.maxBytes / 1024 / 1024} MB`);
    expect(ERROR_MESSAGES.too_many_pages).toContain(String(LIMITS.file.maxPages));
    expect(ERROR_MESSAGES.too_many_processing).toMatch(/^Two /);
  });
  it("validates api errors and ask requests", () => {
    expect(ApiErrorSchema.parse({ code: "rate_limited", message: "x", retryAfterSeconds: 3 }).code).toBe(
      "rate_limited",
    );
    expect(ApiErrorSchema.safeParse({ code: "nope", message: "x" }).success).toBe(false);
    expect(AskRequestSchema.parse({ question: "  hi  " }).question).toBe("hi");
    expect(AskRequestSchema.safeParse({ question: "   " }).success).toBe(false);
    expect(AskRequestSchema.safeParse({ question: "a".repeat(2001) }).success).toBe(false);
    expect(AskRequestSchema.safeParse({ question: "q", documentIds: ["not-uuid"] }).success).toBe(false);
  });
  it("accepts valid uuid lists and caps them at the document limit", () => {
    const u = "3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e";
    expect(AskRequestSchema.safeParse({ question: "q", documentIds: [u, u] }).success).toBe(true);
    expect(
      AskRequestSchema.safeParse({ question: "q", documentIds: Array(LIMITS.user.maxDocuments + 1).fill(u) }).success,
    ).toBe(false);
  });
  it("lists processing statuses", () => {
    expect(PROCESSING_STATUSES).toEqual(["queued", "reading", "indexing", "waiting_budget", "needs_decision"]);
  });
});
