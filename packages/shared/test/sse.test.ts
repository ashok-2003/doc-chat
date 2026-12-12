import { describe, expect, it } from "vitest";
import {
  CitationDtoSchema,
  MessageDtoSchema,
  SseEventSchema,
  UsageDtoSchema,
  VersionDtoSchema,
  DocumentDtoSchema,
} from "../src/index.js";

const id = "3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e";
const citation = {
  documentId: id,
  versionId: id,
  contentHash: "abc",
  title: "T",
  pageStart: 1,
  pageEnd: 2,
  headingPath: ["A"],
  quote: "some quote",
  flagged: false,
  available: true,
};
const version = {
  id,
  versionNo: 1,
  fileName: "a.pdf",
  mime: "application/pdf",
  bytes: 10,
  pages: null,
  status: "ready",
  error: null,
  stats: { pagesTotal: 3, partial: { searchablePages: 1, totalPages: 3 } },
  createdAt: "2026-12-12T00:00:00.000Z",
};

describe("sse", () => {
  it("parses every SSE event type and rejects unknown ones", () => {
    const samples = [
      { type: "progress", stage: "searching", message: "Searching" },
      { type: "citation", n: 1, ...citation },
      { type: "claim", index: 0, text: "x", citations: [1] },
      {
        type: "done",
        status: "partial",
        missing: null,
        partlySearchable: [{ title: "T", searchablePages: 1, totalPages: 3 }],
        messageId: id,
      },
      { type: "error", code: "rate_limited", message: "slow down", retryAfterSeconds: 5 },
    ];
    for (const s of samples) expect(SseEventSchema.safeParse(s).success).toBe(true);
    expect(SseEventSchema.safeParse({ type: "x" }).success).toBe(false);
    expect(SseEventSchema.safeParse({ type: "progress", stage: "nope", message: "m" }).success).toBe(false);
  });
  it("validates dto schemas", () => {
    expect(CitationDtoSchema.safeParse({ n: 1, ...citation }).success).toBe(true);
    expect(VersionDtoSchema.safeParse(version).success).toBe(true);
    expect(
      DocumentDtoSchema.safeParse({
        id,
        title: "T",
        createdAt: "2026-12-12T00:00:00.000Z",
        active: null,
        latest: version,
        versionCount: 1,
      }).success,
    ).toBe(true);
    expect(
      MessageDtoSchema.safeParse({
        id,
        role: "assistant",
        status: "answered",
        text: "t",
        claims: [{ text: "c", citations: [1] }],
        missing: null,
        partlySearchable: [],
        citations: [{ n: 1, ...citation }],
        replaced: null,
        createdAt: "2026-12-12T00:00:00.000Z",
      }).success,
    ).toBe(true);
    const u = { used: 1, max: 2 };
    expect(
      UsageDtoSchema.safeParse({
        documents: u,
        storageBytes: u,
        uploadsThisHour: u,
        aiPagesToday: u,
        chatTokensToday: u,
        chatBudgetOpen: true,
        readingBudgetOpen: false,
      }).success,
    ).toBe(true);
  });
});
