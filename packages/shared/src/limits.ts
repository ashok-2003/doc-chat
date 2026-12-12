export const APP_NAME = "Doc Chat";

export const LIMITS = {
  file: { maxBytes: 25 * 1024 * 1024, maxPages: 300 },
  user: {
    maxDocuments: 10,
    maxTotalBytes: 100 * 1024 * 1024,
    uploadsPerHour: 20,
    apiCallsPerMinute: 120,
    maxProcessing: 2,
    maxStreams: 1,
    aiPagesPerDay: 300,
    chatTokensPerDay: 200_000,
  },
  ip: { newUsersPerHour: 20, requestsPerMinute: 300 },
  chat: { burst: 5, refillSeconds: 15, maxQuestionChars: 2_000, streamTtlSeconds: 120, streamRetrySeconds: 5 },
  budget: { readingUsdPerDay: 4, chatUsdPerDay: 1 }, // global, reset 00:00 UTC
  /** The upload body deadline grows with the declared size from min to max (the 25 MB cap). */
  upload: { receiveMinMs: 60_000, receiveMaxMs: 180_000 },
  /** Node's request timeout must outlast the longest upload body, or it would cut an upload the route still allows. */
  http: { requestTimeoutMs: 210_000, headersTimeoutMs: 30_000 },
  docx: { maxUncompressedBytes: 50 * 1024 * 1024, maxEntries: 2_000, maxRatio: 100 },
} as const;
