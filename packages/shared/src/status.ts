import { z } from "zod";

export const VersionStatusSchema = z.enum([
  "queued",
  "reading",
  "indexing",
  "ready",
  "failed",
  "waiting_budget",
  "needs_decision",
  "superseded",
]);
export type VersionStatus = z.infer<typeof VersionStatusSchema>;

export const PROCESSING_STATUSES: readonly VersionStatus[] = [
  "queued",
  "reading",
  "indexing",
  "waiting_budget",
  "needs_decision",
];

export const VersionStatsSchema = z.object({
  pagesTotal: z.number().optional(),
  pagesDone: z.number().optional(),
  pagesAiRead: z.number().optional(),
  pagesReused: z.number().optional(),
  chunksTotal: z.number().optional(),
  chunksReused: z.number().optional(),
  chunksEmbedded: z.number().optional(),
  lowConfidencePages: z.array(z.number()).optional(),
  /** PDF pages with invisible text: the AI page reader reads them from the rendered image (never their text layer), or they add no text. */
  hiddenTextPages: z.array(z.number()).optional(),
  /** Hidden-text pages the AI page reader could not read (page quota or budget): they add no text. */
  unreadHiddenPages: z.array(z.number()).optional(),
  flaggedChunks: z.number().optional(),
  partial: z.object({ searchablePages: z.number(), totalPages: z.number() }).optional(),
  similarTo: z.object({ documentId: z.string(), title: z.string(), match: z.number() }).optional(),
  resumeAt: z.string().nullable().optional(),
});
export type VersionStats = z.infer<typeof VersionStatsSchema>;
