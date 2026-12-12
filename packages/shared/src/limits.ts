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
  docx: { maxUncompressedBytes: 50 * 1024 * 1024, maxEntries: 2_000, maxRatio: 100 },
} as const;
