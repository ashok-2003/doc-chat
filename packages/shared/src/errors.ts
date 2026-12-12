import { z } from "zod";
import { LIMITS } from "./limits.js";

const MB = 1024 * 1024;
const WORDS = ["Zero", "One", "Two", "Three", "Four", "Five"];

export const ErrorCodeSchema = z.enum([
  "rate_limited",
  "quota_documents",
  "quota_storage",
  "too_many_processing",
  "file_too_large",
  "too_many_pages",
  "unsupported_type",
  "encrypted_pdf",
  "corrupt_file",
  "duplicate_file",
  "version_in_progress",
  "budget_exhausted",
  "ai_busy",
  "not_found",
  "invalid_request",
  "forbidden_origin",
  "upload_timeout",
  "busy",
  "internal",
]);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

/** Plain-language messages for a non-technical reader; the API reuses this map. */
export const ERROR_MESSAGES: Record<ErrorCode, string> = {
  rate_limited: "You are going a bit fast. Please wait a moment and try again.",
  quota_documents: `You already have ${LIMITS.user.maxDocuments} documents. Delete one to upload another.`,
  quota_storage: `This upload would go past your ${LIMITS.user.maxTotalBytes / MB} MB of storage.`,
  too_many_processing: `${WORDS[LIMITS.user.maxProcessing] ?? LIMITS.user.maxProcessing} documents are already being processed. Please wait for one to finish.`,
  file_too_large: `This file is larger than ${LIMITS.file.maxBytes / MB} MB.`,
  too_many_pages: `This file has more than ${LIMITS.file.maxPages} pages.`,
  unsupported_type: "Only PDF, Word (.docx), .txt and .md files are supported.",
  encrypted_pdf: "This PDF is password protected. Remove the password and upload it again.",
  corrupt_file: "We could not read this file. It may be damaged.",
  duplicate_file: "You have already uploaded this exact file.",
  version_in_progress: "A newer version of this document is still being processed.",
  budget_exhausted: "The daily capacity for this feature has been used up. Please try again tomorrow.",
  ai_busy: "The free AI quota for this demo is used up for now. Try again later.",
  not_found: "We could not find what you asked for.",
  invalid_request: "That request was not valid. Please check it and try again.",
  forbidden_origin: "This request came from a different website, so it was blocked.",
  upload_timeout: "The upload took too long. Please try again.",
  busy: "The server is busy. Please try again in a minute.",
  internal: "Something went wrong on our side. Please try again.",
};

/** `ai_busy` when it is a per-day quota: the same sentence, with "tomorrow". */
export const AI_BUSY_TOMORROW_MESSAGE = ERROR_MESSAGES.ai_busy.replace("Try again later.", "Try again tomorrow.");

/** Shown near the upload area when the app runs on Google's free AI tier (`aiTier: "free"`). */
export const FREE_TIER_NOTICE =
  "This demo runs on a free AI tier: Google may use uploaded content to improve its products. Please don't upload private documents.";

export const ApiErrorSchema: z.ZodType<{ code: ErrorCode; message: string; retryAfterSeconds?: number }> = z.object({
  code: ErrorCodeSchema,
  message: z.string(),
  retryAfterSeconds: z.number().optional(),
});
