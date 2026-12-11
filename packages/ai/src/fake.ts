import { setTimeout as sleep } from "node:timers/promises";
import { RAG } from "@doc-chat/shared";
import type { ChatTurn, OnUsage, Providers, UsageKind } from "./ports.js";
import type { AnswerJson } from "./schemas.js";

// Deterministic providers for tests and the e2e run: no network, no keys, zero cost.

export type FakeScript = {
  /** Raw JSON text the generator returns instead of its default answer. */
  answer?: string | ((prompt: { system: string; user: string }) => string);
  /** Reranker score per document index (missing entries score 0). */
  rerankScores?: number[];
  judge?: { sufficient: boolean; missing: string };
  rewrite?: (question: string, history: ChatTurn[]) => string;
  /** Wait this long before each embedding call returns. */
  embedDelayMs?: number;
};

const STREAM_CHUNK_CHARS = 8;

const words = (text: string): string[] =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];

function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

/** Hashed bag of words, L2-normalized. Text without words hashes as one empty word, so the vector is never zero. */
function embedText(text: string): number[] {
  const v = new Array<number>(RAG.embedDims).fill(0);
  const tokens = words(text);
  for (const w of tokens.length ? tokens : [""]) v[fnv1a(w) % RAG.embedDims]! += 1;
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return v.map((x) => x / norm);
}

function overlap(query: string, doc: string): number {
  const q = new Set(words(query));
  if (q.size === 0) return 0;
  const d = new Set(words(doc));
  let hit = 0;
  for (const w of q) if (d.has(w)) hit++;
  return hit / q.size;
}

const METADATA_LINE = /^(title|document|pages?|section|heading(?: path)?|headings)\s*:/i;

/** First sentence of the <<SOURCE S1 {boundary}>> … <<END S1 {boundary}>> block, skipping metadata lines. */
function firstSentenceOfS1(user: string): string | null {
  const block = /<<SOURCE S1 (\S+?)>>[^\n]*\n([\s\S]*?)<<END S1 \1>>/.exec(user);
  if (!block) return null;
  const body = block[2]!
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !METADATA_LINE.test(l))
    .join(" ");
  if (!body) return null;
  return (/^.+?[.!?।](?=\s|$)/u.exec(body)?.[0] ?? body).trim();
}

function defaultAnswer(user: string): string {
  const sentence = firstSentenceOfS1(user);
  const answer: AnswerJson = sentence
    ? { claims: [{ text: sentence, citations: [{ source: "S1", quote: sentence }] }], status: "answered", missing: "" }
    : { claims: [], status: "insufficient", missing: "The sources do not cover this question." };
  return JSON.stringify(answer);
}

export function createFakeProviders(opts: { onUsage?: OnUsage; script?: FakeScript } = {}): Providers {
  const { onUsage = () => {}, script = {} } = opts;
  const report = (kind: UsageKind, model: string, input: string, output = "") =>
    onUsage({ kind, model, inputTokens: words(input).length, outputTokens: words(output).length, costUsd: 0 });

  const answerText = (p: { system: string; user: string }) =>
    script.answer === undefined
      ? defaultAnswer(p.user)
      : typeof script.answer === "string"
        ? script.answer
        : script.answer(p);

  const embed = async (texts: string[]) => {
    if (script.embedDelayMs) await sleep(script.embedDelayMs);
    await report("embed", "fake-embedding", texts.join(" "));
    return texts.map(embedText);
  };

  return {
    embedder: {
      model: "fake-embedding",
      embedDocuments: embed,
      embedQuery: async (text) => (await embed([text]))[0]!,
    },
    reranker: {
      async rerank(query, docs, topK, signal) {
        signal?.throwIfAborted();
        await report("rerank", "fake-rerank", [query, ...docs].join(" "));
        return docs
          .map((doc, index) => ({
            index,
            score: script.rerankScores ? (script.rerankScores[index] ?? 0) : overlap(query, doc),
          }))
          .sort((a, b) => b.score - a.score || a.index - b.index)
          .slice(0, topK);
      },
    },
    reader: {
      async readPage({ textLayer }) {
        const page = textLayer.trim() || "[illegible]";
        await report("read_page", "fake-flash", textLayer, page);
        return page;
      },
    },
    generator: {
      async *streamAnswer(p, signal) {
        const text = answerText(p);
        try {
          for (let i = 0; i < text.length; i += STREAM_CHUNK_CHARS) {
            signal.throwIfAborted();
            yield text.slice(i, i + STREAM_CHUNK_CHARS);
            await new Promise((r) => setImmediate(r));
          }
          signal.throwIfAborted();
        } finally {
          await report("answer", "fake-flash", p.system + " " + p.user, text);
        }
      },
      async answer(p, signal) {
        signal.throwIfAborted();
        const text = answerText(p);
        await report("answer", "fake-flash", p.system + " " + p.user, text);
        return text;
      },
    },
    judge: {
      async sufficiency(question, context) {
        await report("judge", "fake-flash-lite", question + " " + context);
        return script.judge ?? { sufficient: true, missing: "" };
      },
    },
    rewriter: {
      async standalone(history, question) {
        const out = script.rewrite ? script.rewrite(question, history) : question;
        await report("rewrite", "fake-flash-lite", question, out);
        return out;
      },
    },
  };
}
