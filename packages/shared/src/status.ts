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
  /** The user's answer to "this looks like a new version": recorded so no retry or re-sent job asks again. */
  decision: z.enum(["replace", "separate"]).optional(),
  /** Set once the version has passed the similarity step (found nothing similar): a retry does not repeat it. */
  similarityChecked: z.boolean().optional(),
  resumeAt: z.string().nullable().optional(),
  /** How often the stuck-ingest sweeper re-sent this version's job; after 2 a version that is stuck again fails. */
  resends: z.number().optional(),
});
export type VersionStats = z.infer<typeof VersionStatsSchema>;
