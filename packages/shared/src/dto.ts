import { z } from "zod";
import { LIMITS } from "./limits.js";
import { VersionStatsSchema, VersionStatusSchema } from "./status.js";

export const VersionDtoSchema = z.object({
  id: z.string(),
  versionNo: z.number(),
  fileName: z.string(),
  mime: z.string(),
  bytes: z.number(),
  pages: z.number().nullable(),
  status: VersionStatusSchema,
  error: z.string().nullable(),
  stats: VersionStatsSchema,
  createdAt: z.string(),
});
export type VersionDto = z.infer<typeof VersionDtoSchema>;

export const DocumentDtoSchema = z.object({
  id: z.string(),
  title: z.string(),
  createdAt: z.string(),
  active: VersionDtoSchema.nullable(),
  latest: VersionDtoSchema,
  versionCount: z.number(),
});
export type DocumentDto = z.infer<typeof DocumentDtoSchema>;

export const CitationDtoSchema = z.object({
  n: z.number(),
  documentId: z.string(),
  versionId: z.string(),
  contentHash: z.string(),
  title: z.string(),
  pageStart: z.number().nullable(),
  pageEnd: z.number().nullable(),
  headingPath: z.array(z.string()),
  quote: z.string(),
  flagged: z.boolean(),
  available: z.boolean(),
});
export type CitationDto = z.infer<typeof CitationDtoSchema>;

export const MessageDtoSchema = z.object({
  id: z.string(),
  role: z.enum(["user", "assistant"]),
  status: z.string(),
  text: z.string().nullable(),
  claims: z.array(z.object({ text: z.string(), citations: z.array(z.number()) })),
  missing: z.string().nullable(),
  partlySearchable: z.array(z.object({ title: z.string(), searchablePages: z.number(), totalPages: z.number() })),
  citations: z.array(CitationDtoSchema),
  replaced: z.object({ versionNo: z.number() }).nullable(),
  createdAt: z.string(),
});
export type MessageDto = z.infer<typeof MessageDtoSchema>;

const Meter = z.object({ used: z.number(), max: z.number() });
export const UsageDtoSchema = z.object({
  documents: Meter,
  storageBytes: Meter,
  uploadsThisHour: Meter,
  aiPagesToday: Meter,
  chatTokensToday: Meter,
  chatBudgetOpen: z.boolean(),
  readingBudgetOpen: z.boolean(),
  /** "free": the app runs on Google's free Gemini tier (Flash-Lite, small daily quotas). */
  aiTier: z.enum(["free", "paid"]).default("paid"),
});
export type UsageDto = z.infer<typeof UsageDtoSchema>;

/** The source panel's view of a cited chunk. `fileUrl`: a short-lived link to the PDF, only while its version is active. */
export const SourceDtoSchema = z.object({
  text: z.string(),
  prefix: z.string(),
  pageStart: z.number().nullable(),
  pageEnd: z.number().nullable(),
  headingPath: z.array(z.string()),
  flagged: z.boolean(),
  mime: z.string(),
  fileUrl: z.string().nullable(),
});
export type SourceDto = z.infer<typeof SourceDtoSchema>;

export const AskRequestSchema = z.object({
  question: z.string().trim().min(1).max(LIMITS.chat.maxQuestionChars),
  documentIds: z.array(z.uuid()).max(LIMITS.user.maxDocuments).optional(),
});
export type AskRequest = z.infer<typeof AskRequestSchema>;
