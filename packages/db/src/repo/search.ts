// Hybrid retrieval (spec §9, §10): vector top RAG.vectorK + keyword top RAG.keywordK + exact IDs, fused with reciprocal
// rank fusion (k = RAG.rrfK) in ONE statement, so all three lists see one snapshot. Row-level security scopes every
// table to the current user. There is deliberately no HNSW or GIN use here: under RLS the planner can't push the tsquery
// match into the GIN index, and the per-user exact scan (a few thousand to ~12k chunks) is the design.
import { RAG } from "@doc-chat/shared";
import type { UserTx } from "../with-user.js";

/** Structurally identical to `Candidate` in @doc-chat/rag (db must not import rag). `rerank` is always null here. */
export type SearchCandidate = {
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

type Row = Omit<SearchCandidate, "embedding" | "rerank" | "rrf"> & { embedding: string; rrf?: string | number };

const toCandidate = (r: Row): SearchCandidate => ({
  documentId: r.documentId,
  title: r.title,
  versionId: r.versionId,
  ordinal: r.ordinal,
  contentHash: r.contentHash,
  pageStart: r.pageStart,
  pageEnd: r.pageEnd,
  headingPath: r.headingPath,
  kind: r.kind,
  lang: r.lang,
  flagged: r.flagged,
  content: r.content,
  prefix: r.prefix,
  // halfvec arrives as text: "[0.1,0.2,...]"
  embedding: JSON.parse(r.embedding) as number[],
  rrf: r.rrf === undefined ? 0 : Number(r.rrf),
  rerank: null,
});

/** The candidate columns, camel-cased, from a `d` (documents), `vc` (version_chunks) and `cc` (chunk_contents) alias. */
const COLUMNS = `d.id AS "documentId", d.title, vc.version_id AS "versionId", vc.ordinal, vc.content_hash AS "contentHash",
  vc.page_start AS "pageStart", vc.page_end AS "pageEnd", vc.heading_path AS "headingPath", cc.kind, cc.lang, cc.flagged,
  cc.content, cc.prefix, cc.embedding AS emb`;

/** The same columns with the vector as text, for queries that return candidates directly. */
const COLUMNS_TEXT = COLUMNS.replace("cc.embedding AS emb", "cc.embedding::text AS embedding");

/** Escapes LIKE metacharacters with a backslash, LIKE's default escape character, so an ID is matched literally. */
const likePattern = (id: string): string => `%${id.replace(/[\\%_]/g, "\\$&")}%`;

/** Hindi function words: left out of the simple-config query, where nothing else would drop them. */
const HINDI_STOP_WORDS = new Set(
  "क्या है हैं का की के में से को और या यह वह एक पर भी तो ही नहीं कि जो था थी थे हो कर लिए गया गई".split(" "),
);

const stripNul = (s: string): string => s.replaceAll("\0", "");

/**
 * The words the simple-config query is built from: whitespace-separated tokens with edge punctuation trimmed and Hindi
 * stop words removed. English stop words are dropped in SQL (a word whose english tsvector is empty), because
 * plainto_tsquery('simple', ...) keeps every word and an OR query over "what is the" matches nearly every chunk.
 */
const simpleWords = (text: string): string[] =>
  stripNul(text)
    .split(/\s+/)
    .map((w) => w.replace(/^[^\p{L}\p{M}\p{N}]+|[^\p{L}\p{M}\p{N}]+$/gu, ""))
    .filter((w) => w !== "" && !HINDI_STOP_WORDS.has(w));

/** Exact IDs as LIKE patterns: NUL bytes removed, blank IDs dropped (they would become %% and match everything), deduplicated. */
const idPatterns = (ids: string[]): string[] =>
  [...new Set(ids.map((id) => stripNul(id).trim()).filter((id) => id !== ""))].map(likePattern);

const vectorText = (v: number[]): string => `[${v.join(",")}]`;

const SEARCH_SQL = `
WITH cand AS NOT MATERIALIZED (
  SELECT ${COLUMNS}, cc.tsv
  FROM documents d
  JOIN version_chunks vc ON vc.version_id = d.active_version_id
  JOIN chunk_contents cc ON cc.user_id = vc.user_id AND cc.hash = vc.content_hash AND cc.embed_model = $4
  WHERE d.active_version_id IS NOT NULL AND ($5::uuid[] IS NULL OR d.id = ANY($5))
),
q AS MATERIALIZED (
  SELECT CASE WHEN e IS NULL THEN s WHEN s IS NULL THEN e ELSE e || s END AS query
  FROM (SELECT NULLIF(replace(plainto_tsquery('english', $2)::text, '&', '|'), '')::tsquery AS e,
               NULLIF(replace(plainto_tsquery('simple', (SELECT string_agg(w, ' ') FROM unnest($8::text[]) AS w
                                           WHERE w !~ '^[A-Za-z]+$' OR to_tsvector('english', w) <> ''))::text, '&', '|'), '')::tsquery AS s) t
),
-- One pass over the user's chunks computes all three signals; only keys and three numbers are kept per row.
scored AS MATERIALIZED (
  SELECT cand."versionId", cand.ordinal,
         cand.emb <=> $1::halfvec AS dist,
         CASE WHEN $6 AND q.query IS NOT NULL AND cand.tsv @@ q.query THEN ts_rank_cd(cand.tsv, q.query) END AS rank,
         CASE WHEN $6 AND cardinality($3::text[]) > 0
              THEN (SELECT count(*) FROM unnest($3::text[]) AS p WHERE cand.content ILIKE p) END AS hits
  FROM cand, q
),
vec AS (
  SELECT "versionId", ordinal, row_number() OVER (ORDER BY dist, "versionId", ordinal) AS r
  FROM (SELECT * FROM scored ORDER BY dist, "versionId", ordinal LIMIT ${RAG.vectorK}) v
),
kw AS (
  SELECT "versionId", ordinal, row_number() OVER (ORDER BY rank DESC, "versionId", ordinal) AS r
  FROM (SELECT * FROM scored WHERE rank IS NOT NULL ORDER BY rank DESC, "versionId", ordinal LIMIT ${RAG.keywordK}) k
),
ex AS (
  SELECT "versionId", ordinal, row_number() OVER (ORDER BY hits DESC, "versionId", ordinal) AS r
  FROM (SELECT * FROM scored WHERE hits > 0 ORDER BY hits DESC, "versionId", ordinal LIMIT ${RAG.keywordK}) e
),
fused AS (
  SELECT "versionId", ordinal, sum(1.0 / (${RAG.rrfK} + r)) AS rrf
  FROM (SELECT * FROM vec UNION ALL SELECT * FROM kw UNION ALL SELECT * FROM ex) lists
  GROUP BY "versionId", ordinal ORDER BY rrf DESC, "versionId", ordinal LIMIT $7
)
SELECT cand."documentId", cand.title, cand."versionId", cand.ordinal, cand."contentHash", cand."pageStart", cand."pageEnd",
       cand."headingPath", cand.kind, cand.lang, cand.flagged, cand.content, cand.prefix, cand.emb::text AS embedding, fused.rrf
FROM fused JOIN cand ON cand."versionId" = fused."versionId" AND cand.ordinal = fused.ordinal
ORDER BY fused.rrf DESC, cand."versionId", cand.ordinal`;

/**
 * Vector, keyword (English stems OR simple word forms, so Hindi works) and exact-ID lists fused by RRF (k = 60), over
 * the current user's active versions. `documentIds: undefined` means every document; `[]` means none. `mode: "vector"` leaves out the keyword and exact lists (eval ablation).
 */
export async function hybridSearch(
  tx: UserTx,
  p: {
    embedding: number[];
    text: string;
    exactIds: string[];
    embedModel: string;
    documentIds?: string[];
    mode: "vector" | "hybrid";
    limit: number;
  },
): Promise<SearchCandidate[]> {
  const words = simpleWords(p.text);
  const { rows } = await tx.client.query<Row>(SEARCH_SQL, [
    vectorText(p.embedding),
    words.join(" "),
    idPatterns(p.exactIds),
    p.embedModel,
    p.documentIds ?? null,
    p.mode === "hybrid",
    p.limit,
    words,
  ]);
  return rows.map(toCandidate);
}

/** For each hit, the chunks of the same version within ±radius ordinals (deduplicated); active versions only. */
export async function neighborChunks(
  tx: UserTx,
  hits: { versionId: string; ordinal: number }[],
  radius: number,
  embedModel: string,
): Promise<SearchCandidate[]> {
  if (hits.length === 0) return [];
  const { rows } = await tx.client.query<Row>(
    `SELECT DISTINCT ${COLUMNS_TEXT}
     FROM unnest($1::uuid[], $2::int[]) AS h(version_id, ordinal)
     JOIN version_chunks vc ON vc.version_id = h.version_id AND vc.ordinal BETWEEN h.ordinal - $3::int AND h.ordinal + $3::int
     JOIN documents d ON d.active_version_id = vc.version_id
     JOIN chunk_contents cc ON cc.user_id = vc.user_id AND cc.hash = vc.content_hash AND cc.embed_model = $4
     ORDER BY "versionId", vc.ordinal`,
    [hits.map((h) => h.versionId), hits.map((h) => h.ordinal), radius, embedModel],
  );
  return rows.map(toCandidate);
}

/** Chunks by (version, content hash, ordinal), only where the version is still active (retrieval cache). */
export async function chunksByKeys(
  tx: UserTx,
  keys: { versionId: string; contentHash: string; ordinal: number }[],
  embedModel: string,
): Promise<SearchCandidate[]> {
  if (keys.length === 0) return [];
  const { rows } = await tx.client.query<Row>(
    `SELECT ${COLUMNS_TEXT}
     FROM unnest($1::uuid[], $2::text[], $3::int[]) AS k(version_id, content_hash, ordinal)
     JOIN version_chunks vc ON vc.version_id = k.version_id AND vc.content_hash = k.content_hash AND vc.ordinal = k.ordinal
     JOIN documents d ON d.active_version_id = vc.version_id
     JOIN chunk_contents cc ON cc.user_id = vc.user_id AND cc.hash = vc.content_hash AND cc.embed_model = $4
     ORDER BY "versionId", vc.ordinal`,
    [keys.map((k) => k.versionId), keys.map((k) => k.contentHash), keys.map((k) => k.ordinal), embedModel],
  );
  return rows.map(toCandidate);
}

/**
 * Active documents whose version stats say fewer pages were searchable than the document has; with `documentIds`,
 * only those documents.
 */
export async function partlySearchable(
  tx: UserTx,
  documentIds?: string[],
): Promise<{ title: string; searchablePages: number; totalPages: number }[]> {
  const { rows } = await tx.client.query<{ title: string; searchablePages: number; totalPages: number }>(
    `SELECT d.title, (v.stats #>> '{partial,searchablePages}')::int AS "searchablePages",
            (v.stats #>> '{partial,totalPages}')::int AS "totalPages"
     FROM documents d JOIN document_versions v ON v.id = d.active_version_id
     WHERE (v.stats #>> '{partial,searchablePages}')::int < (v.stats #>> '{partial,totalPages}')::int
       AND ($1::uuid[] IS NULL OR d.id = ANY($1::uuid[]))
     ORDER BY d.title, d.id`,
    [documentIds && documentIds.length > 0 ? documentIds : null],
  );
  return rows;
}
