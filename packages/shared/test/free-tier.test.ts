import { describe, expect, it } from "vitest";
import {
  AI_BUSY_TOMORROW_MESSAGE,
  ERROR_MESSAGES,
  ErrorCodeSchema,
  FREE_TIER_NOTICE,
  RAG,
  SseEventSchema,
  UsageDtoSchema,
} from "../src/index.js";

const u = { used: 1, max: 2 };
const usage = {
  documents: u,
  storageBytes: u,
  uploadsThisHour: u,
  aiPagesToday: u,
  chatTokensToday: u,
  chatBudgetOpen: true,
  readingBudgetOpen: true,
};

describe("free tier shared values", () => {
  it("ai_busy is an error code with the plain message, and a 'tomorrow' variant", () => {
    expect(ErrorCodeSchema.options).toContain("ai_busy");
    expect(ERROR_MESSAGES.ai_busy).toBe("The free AI quota for this demo is used up for now. Try again later.");
    expect(AI_BUSY_TOMORROW_MESSAGE).toBe("The free AI quota for this demo is used up for now. Try again tomorrow.");
  });

  it("an ai_busy SSE error event carries retryAfterSeconds", () => {
    const e = { type: "error", code: "ai_busy", message: ERROR_MESSAGES.ai_busy, retryAfterSeconds: 30 };
    expect(SseEventSchema.safeParse(e).success).toBe(true);
  });

  it("usage carries aiTier, 'paid' when the server omits it", () => {
    expect(UsageDtoSchema.parse(usage).aiTier).toBe("paid");
    expect(UsageDtoSchema.parse({ ...usage, aiTier: "free" }).aiTier).toBe("free");
    expect(UsageDtoSchema.safeParse({ ...usage, aiTier: "gold" }).success).toBe(false);
  });

  it("the notice names the free tier and tells people not to upload private documents", () => {
    expect(FREE_TIER_NOTICE).toBe(
      "This demo runs on a free AI tier: Google may use uploaded content to improve its products. Please don't upload private documents.",
    );
  });

  it("an embedding request is capped at 20K estimated tokens", () => {
    expect(RAG.embedBatchMaxTokens).toBe(20_000);
  });
});
