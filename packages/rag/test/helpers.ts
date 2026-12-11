import type { Candidate, ContextUnit } from "../src/index.js";

export function cand(over: Partial<Candidate> = {}): Candidate {
  return {
    documentId: "d1",
    title: "Policy",
    versionId: "v1",
    ordinal: 0,
    contentHash: "h",
    pageStart: 1,
    pageEnd: 1,
    headingPath: ["Fees"],
    kind: "text",
    lang: "en",
    flagged: false,
    content: "text",
    prefix: "",
    embedding: [1, 0],
    rrf: 0.5,
    rerank: null,
    ...over,
  };
}

export function unitOf(...contents: string[]): ContextUnit[] {
  const chunks = contents.map((content, i) => cand({ ordinal: i, content }));
  return [{ ref: "S1", hit: chunks[0] as Candidate, chunks }];
}
