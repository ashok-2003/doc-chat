import type { Candidate } from "./types.js";

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

const DUPLICATE_COSINE = 0.95;

function normalizer(values: number[]): (v: number) => number {
  if (values.length === 0) return () => 1;
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  return hi === lo ? () => 1 : (v) => (v - lo) / (hi - lo);
}

/**
 * Maximal marginal relevance. Relevance is the rerank score when present, else the RRF score,
 * each scaled to 0-1 within the list. Near-duplicates (cosine > 0.95 to a kept candidate,
 * visited in relevance order) are dropped first.
 */
export function mmr(candidates: Candidate[], k: number, lambda: number): Candidate[] {
  const reranked = candidates.filter((c) => c.rerank !== null).map((c) => c.rerank as number);
  const fused = candidates.filter((c) => c.rerank === null).map((c) => c.rrf);
  const normRerank = normalizer(reranked);
  const normRrf = normalizer(fused);
  const scored = candidates
    .map((c, i) => ({ c, i, rel: c.rerank !== null ? normRerank(c.rerank) : normRrf(c.rrf) }))
    .sort((a, b) => b.rel - a.rel || a.i - b.i);

  const unique: typeof scored = [];
  for (const s of scored) {
    if (unique.every((u) => cosine(u.c.embedding, s.c.embedding) <= DUPLICATE_COSINE)) unique.push(s);
  }

  const picked: typeof scored = [];
  const rest = [...unique];
  while (picked.length < k && rest.length > 0) {
    let bestIdx = 0;
    let bestScore = -Infinity;
    rest.forEach((s, idx) => {
      const redundancy = picked.reduce((m, p) => Math.max(m, cosine(p.c.embedding, s.c.embedding)), 0);
      const score = lambda * s.rel - (1 - lambda) * redundancy;
      if (score > bestScore) {
        bestScore = score;
        bestIdx = idx;
      }
    });
    picked.push(rest.splice(bestIdx, 1)[0] as (typeof scored)[number]);
  }
  return picked.map((p) => p.c);
}
