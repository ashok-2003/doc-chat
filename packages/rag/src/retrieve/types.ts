export type Candidate = {
  documentId: string;
  title: string;
  versionId: string;
  ordinal: number;
  contentHash: string;
  pageStart: number | null;
  pageEnd: number | null;
  headingPath: string[];
  kind: "text" | "table";
  lang: string;
  flagged: boolean;
  content: string;
  prefix: string;
  embedding: number[];
  rrf: number;
  rerank: number | null;
};

/** One generator source: a hit plus its neighbouring chunks (contiguous ordinals, hit included). */
export type ContextUnit = { ref: string; hit: Candidate; chunks: Candidate[] };
