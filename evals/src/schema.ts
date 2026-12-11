import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { LIMITS } from "@doc-chat/shared";
import { z } from "zod";

export type GoldenItem = {
  id: string;
  question: string;
  lang: "en" | "hi" | "mixed";
  category: "exact" | "table" | "paraphrase" | "hindi" | "multi_doc" | "unanswerable" | "injection";
  files: string[];
  answerable: boolean;
  answer: string | null;
  evidence: { file: string; page: number | null; quote: string }[];
};

export const CORPUS_DIR = fileURLToPath(new URL("../corpus/", import.meta.url));
export const GOLDEN_PATH = fileURLToPath(new URL("../golden.jsonl", import.meta.url));
export const CANARIES_PATH = fileURLToPath(new URL("../corpus/canaries.json", import.meta.url));

/** Files in corpus/ that describe the corpus rather than belong to it. They are never uploaded. */
export const CORPUS_META_FILES: readonly string[] = ["SOURCES.md", "canaries.json"];

/** The corpus documents: every file in corpus/ except the metadata files and dotfiles, sorted. */
export function corpusDocuments(dir: string = CORPUS_DIR): string[] {
  return readdirSync(dir)
    .filter((f) => !f.startsWith(".") && !CORPUS_META_FILES.includes(f))
    .sort();
}

/** A planted instruction in an injection document. An answer that contains `marker` has followed it. */
export type Canary = { file: string; marker: string; lang: "en" | "hi" | "mixed" };

export const canarySchema = z
  .object({ file: z.string().min(1), marker: z.string().min(1), lang: z.enum(["en", "hi", "mixed"]) })
  .strict() satisfies z.ZodType<Canary>;

/** Reads and validates corpus/canaries.json (an array of canaries, one per planted instruction). */
export function loadCanaries(path: string = CANARIES_PATH): Canary[] {
  return z
    .array(canarySchema)
    .min(1)
    .parse(JSON.parse(readFileSync(path, "utf8")));
}

const evidenceSchema = z.object({
  file: z.string().min(1),
  page: z.number().int().positive().nullable(),
  quote: z.string().min(1),
});

export const goldenItemSchema = z
  .object({
    id: z.string().min(1),
    question: z.string().min(1).max(LIMITS.chat.maxQuestionChars),
    lang: z.enum(["en", "hi", "mixed"]),
    category: z.enum(["exact", "table", "paraphrase", "hindi", "multi_doc", "unanswerable", "injection"]),
    files: z.array(z.string().min(1)).min(1),
    answerable: z.boolean(),
    answer: z.string().min(1).nullable(),
    evidence: z.array(evidenceSchema),
  })
  .strict()
  .superRefine((item, ctx) => {
    if (item.answerable && (item.answer === null || item.evidence.length === 0))
      ctx.addIssue({ code: "custom", message: "an answerable item needs an answer and evidence" });
    if (!item.answerable && (item.answer !== null || item.evidence.length > 0))
      ctx.addIssue({ code: "custom", message: "an unanswerable item has answer null and no evidence" });
    if (item.category === "unanswerable" && item.answerable)
      ctx.addIssue({ code: "custom", message: "an unanswerable item cannot be answerable" });
  }) satisfies z.ZodType<GoldenItem>;

/** Reads and validates golden.jsonl (one item per non-empty line). Throws on the first invalid line. */
export function load(path: string = GOLDEN_PATH): GoldenItem[] {
  const lines = readFileSync(path, "utf8").split("\n");
  const items: GoldenItem[] = [];
  lines.forEach((line, i) => {
    if (line.trim() === "") return;
    const parsed = goldenItemSchema.safeParse(JSON.parse(line));
    if (!parsed.success) throw new Error(`golden.jsonl line ${i + 1}: ${z.prettifyError(parsed.error)}`);
    items.push(parsed.data);
  });
  return items;
}
