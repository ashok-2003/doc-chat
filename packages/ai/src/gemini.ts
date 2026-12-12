import { RAG } from "@doc-chat/shared";
import {
  FinishReason,
  GoogleGenAI,
  ThinkingLevel,
  type GenerateContentConfig,
  type GenerateContentResponseUsageMetadata,
} from "@google/genai";
import { costOf } from "./cost.js";
import { MODELS } from "./models.js";
import type { OnUsage, Providers, UsageKind } from "./ports.js";
import { judgePrompt, rewritePrompt } from "./prompts.js";
import { ANSWER_SCHEMA, JUDGE_SCHEMA } from "./schemas.js";

/** Output caps (thinking tokens count toward them). They bound the worst-case cost of a single call (spend reservations). */
export const MAX_OUTPUT = { readPage: 8_192, answer: 4_096, small: 1_024 } as const;

// Gemini Embedding 2 has no task_type; Google's docs put the task in the text instead.
const embedQueryText = (q: string) => `task: question answering | query: ${q}`;
const embedDocumentText = (text: string) => `title: none | text: ${text}`;

/** Only for when the API reports no usage (a stream aborted before its first chunk): about 3 characters a token. */
const estimateTokens = (chars: number) => Math.ceil(chars / 3);

/** Gemini parts of the providers: embeddings, page reading, answers, judge, rewriter. Paid-tier key only. */
export function createGeminiProviders(o: { apiKey: string; onUsage: OnUsage }): Omit<Providers, "reranker"> {
  const ai = new GoogleGenAI({ apiKey: o.apiKey });

  const report = (
    kind: UsageKind,
    model: string,
    meta: GenerateContentResponseUsageMetadata | undefined,
    promptChars: number,
  ) => {
    const inputTokens = meta?.promptTokenCount ?? estimateTokens(promptChars);
    const outputTokens = (meta?.candidatesTokenCount ?? 0) + (meta?.thoughtsTokenCount ?? 0);
    return o.onUsage({ kind, model, inputTokens, outputTokens, costUsd: costOf(model, inputTokens, outputTokens) });
  };

  async function embed(texts: string[]): Promise<number[][]> {
    const out: number[][] = [];
    for (let i = 0; i < texts.length; i += RAG.embedBatch) {
      const batch = texts.slice(i, i + RAG.embedBatch);
      // One Content object per text: plain strings in `contents` would be merged into a single embedding.
      const res = await ai.models.embedContent({
        model: MODELS.embed,
        contents: batch.map((text) => ({ parts: [{ text }] })),
        config: { outputDimensionality: RAG.embedDims },
      });
      await report(
        "embed",
        MODELS.embed,
        res.usageMetadata,
        batch.reduce((n, t) => n + t.length, 0),
      );
      const vectors = (res.embeddings ?? []).map((e) => e.values ?? []);
      if (vectors.length !== batch.length || vectors.some((v) => v.length !== RAG.embedDims)) {
        throw new Error(`Gemini returned ${vectors.length} embeddings for ${batch.length} texts, or the wrong size.`);
      }
      out.push(...vectors);
    }
    return out;
  }

  const answerConfig = (system: string, signal: AbortSignal): GenerateContentConfig => ({
    systemInstruction: system,
    responseMimeType: "application/json",
    responseSchema: ANSWER_SCHEMA,
    thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
    maxOutputTokens: MAX_OUTPUT.answer,
    abortSignal: signal,
  });

  // Flash-Lite at minimal thinking, for the judge and the rewriter.
  async function small(kind: "judge" | "rewrite", p: { system: string; user: string }, json: boolean): Promise<string> {
    const res = await ai.models.generateContent({
      model: MODELS.flashLite,
      contents: p.user,
      config: {
        systemInstruction: p.system,
        thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
        maxOutputTokens: MAX_OUTPUT.small,
        ...(json ? { responseMimeType: "application/json", responseSchema: JUDGE_SCHEMA } : {}),
      },
    });
    await report(kind, MODELS.flashLite, res.usageMetadata, p.system.length + p.user.length);
    return res.text ?? "";
  }

  return {
    embedder: {
      model: MODELS.embed,
      embedDocuments: (texts) => embed(texts.map(embedDocumentText)),
      embedQuery: async (text) => (await embed([embedQueryText(text)]))[0]!,
    },

    reader: {
      async readPage({ png, textLayer, pageNo, prompt }) {
        // The text layer is untrusted document text: fenced, and unable to close the fence itself.
        const pageText = `Page ${pageNo}.\n<<TEXT_LAYER>>\n${(textLayer || "(none)").replaceAll("<", "‹").replaceAll(">", "›")}\n<<END_TEXT_LAYER>>`;
        const res = await ai.models.generateContent({
          model: MODELS.flash,
          contents: [
            {
              role: "user",
              parts: [
                { inlineData: { mimeType: "image/png", data: Buffer.from(png).toString("base64") } },
                { text: pageText },
              ],
            },
          ],
          config: {
            systemInstruction: prompt,
            temperature: 0,
            // gemini-3.8-flash has no "minimal" thinking level; LOW is its lowest.
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            maxOutputTokens: MAX_OUTPUT.readPage,
          },
        });
        await report("read_page", MODELS.flash, res.usageMetadata, prompt.length + pageText.length);
        const finish = res.candidates?.[0]?.finishReason;
        if (finish === FinishReason.MAX_TOKENS)
          throw new Error(`Reading page ${pageNo} was cut off at the output limit.`);
        if (!res.text)
          throw new Error(`Gemini returned no text for page ${pageNo} (finish reason: ${finish ?? "unknown"}).`);
        return res.text;
      },
    },

    generator: {
      async *streamAnswer(p, signal) {
        const stream = await ai.models.generateContentStream({
          model: MODELS.flash,
          contents: p.user,
          config: answerConfig(p.system, signal),
        });
        let usage: GenerateContentResponseUsageMetadata | undefined;
        try {
          for await (const chunk of stream) {
            if (chunk.usageMetadata) usage = chunk.usageMetadata;
            const text = chunk.text;
            if (text) yield text;
          }
        } finally {
          // Once the request is accepted, meter it even when the caller aborts or the stream breaks: it is billed.
          await report("answer", MODELS.flash, usage, p.system.length + p.user.length);
        }
      },

      async answer(p, signal) {
        const res = await ai.models.generateContent({
          model: MODELS.flash,
          contents: p.user,
          config: answerConfig(p.system, signal),
        });
        await report("answer", MODELS.flash, res.usageMetadata, p.system.length + p.user.length);
        return res.text ?? "";
      },
    },

    judge: {
      async sufficiency(question, context) {
        const raw = await small("judge", judgePrompt(question, context), true);
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          throw new Error("The sufficiency judge did not return JSON.");
        }
        const v = parsed as { sufficient?: unknown; missing?: unknown };
        if (typeof v?.sufficient !== "boolean" || typeof v.missing !== "string") {
          throw new Error("The sufficiency judge returned an unexpected shape.");
        }
        return { sufficient: v.sufficient, missing: v.missing };
      },
    },

    rewriter: {
      async standalone(history, question) {
        if (history.length === 0) return question; // nothing to resolve, no call
        const out = (await small("rewrite", rewritePrompt(history, question), false)).trim();
        return out || question;
      },
    },
  };
}
