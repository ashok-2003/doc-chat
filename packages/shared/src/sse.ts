import { z } from "zod";
import { CitationDtoSchema } from "./dto.js";
import { ErrorCodeSchema } from "./errors.js";

export const SseEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("progress"),
    stage: z.enum(["searching", "checking", "writing"]),
    message: z.string(),
  }),
  CitationDtoSchema.extend({ type: z.literal("citation") }),
  z.object({
    type: z.literal("claim"),
    index: z.number(),
    text: z.string(),
    citations: z.array(z.number()),
  }),
  z.object({
    type: z.literal("done"),
    status: z.enum(["answered", "partial", "insufficient", "interrupted"]),
    missing: z.string().nullable(),
    partlySearchable: z.array(z.object({ title: z.string(), searchablePages: z.number(), totalPages: z.number() })),
    messageId: z.string(),
  }),
  z.object({
    type: z.literal("error"),
    code: ErrorCodeSchema,
    message: z.string(),
    retryAfterSeconds: z.number().optional(),
  }),
]);
export type SseEvent = z.infer<typeof SseEventSchema>;
