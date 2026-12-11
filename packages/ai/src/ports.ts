// Provider ports. Every model call in the app goes through one of these, so providers can be swapped,
// metered (onUsage) and capped (spend guard).

export type UsageKind = "embed" | "rerank" | "read_page" | "answer" | "judge" | "rewrite";
export type Usage = { kind: UsageKind; model: string; inputTokens: number; outputTokens: number; costUsd: number };
/** Called once after every API call, with what that call cost. */
export type OnUsage = (u: Usage) => void | Promise<void>;

export interface Embedder {
  model: string;
  /** Each text is a chunk's prefix + "\n" + its content. */
  embedDocuments(texts: string[]): Promise<number[][]>;
  embedQuery(text: string): Promise<number[]>;
}

export interface Reranker {
  /** Best first, at most topK; index points into docs. */
  rerank(
    query: string,
    docs: string[],
    topK: number,
    signal?: AbortSignal,
  ): Promise<{ index: number; score: number }[]>;
}

export interface PageReader {
  /** Returns the page as Markdown with tables as HTML. `prompt` holds the reading rules (from packages/rag). */
  readPage(i: { png: Uint8Array; textLayer: string; pageNo: number; prompt: string }): Promise<string>;
}

export interface Generator {
  /** Raw JSON text in ANSWER_SCHEMA, in chunks as the model writes it. */
  streamAnswer(p: { system: string; user: string }, signal: AbortSignal): AsyncIterable<string>;
  /** Raw JSON text in ANSWER_SCHEMA, in one piece (fallback when streaming breaks). */
  answer(p: { system: string; user: string }, signal: AbortSignal): Promise<string>;
}

export interface Judge {
  sufficiency(question: string, context: string): Promise<{ sufficient: boolean; missing: string }>;
}

export type ChatTurn = { role: "user" | "assistant"; text: string };

export interface Rewriter {
  /** Turns a follow-up into a question that stands on its own. */
  standalone(history: ChatTurn[], question: string): Promise<string>;
}

export type Providers = {
  embedder: Embedder;
  reranker: Reranker;
  reader: PageReader;
  generator: Generator;
  judge: Judge;
  rewriter: Rewriter;
};
