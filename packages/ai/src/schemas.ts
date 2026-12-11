import { Type, type Schema } from "@google/genai";

/** The answer contract: what Generator returns as JSON text, and what the claim parser reads. */
export type AnswerJson = {
  claims: { text: string; citations: { source: string; quote: string }[] }[];
  status: "answered" | "partial" | "insufficient";
  missing: string;
};

/** Structured-output schema for answers. Claims come first so they can be shown while the rest streams. */
export const ANSWER_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    claims: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          text: { type: Type.STRING },
          citations: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: { source: { type: Type.STRING }, quote: { type: Type.STRING } },
              required: ["source", "quote"],
              propertyOrdering: ["source", "quote"],
            },
          },
        },
        required: ["text", "citations"],
        propertyOrdering: ["text", "citations"],
      },
    },
    status: { type: Type.STRING, enum: ["answered", "partial", "insufficient"] },
    missing: { type: Type.STRING },
  },
  required: ["claims", "status", "missing"],
  propertyOrdering: ["claims", "status", "missing"],
};

export const JUDGE_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: { sufficient: { type: Type.BOOLEAN }, missing: { type: Type.STRING } },
  required: ["sufficient", "missing"],
  propertyOrdering: ["sufficient", "missing"],
};
