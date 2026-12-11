// Raw-SQL seeding for the search tests. FORCE RLS binds every role, so rows go in through withUser on the runtime pool.
import { createHash, randomUUID } from "node:crypto";
import type { UserTx } from "../src/index.js";

export const EMBED_MODEL = "test-embed";
export const DIMS = 1536;

/** A unit vector along one axis: cosine similarity to another axis vector is 1 for the same axis, 0 otherwise. */
export function axis(i: number): number[] {
  const v = new Array<number>(DIMS).fill(0);
  v[i % DIMS] = 1;
  return v;
}

/** Normalised weighted sum of axis vectors: blend({0: 1, 1: 0.5}) sits between axis 0 and axis 1. */
export function blend(weights: Record<number, number>): number[] {
  const v = new Array<number>(DIMS).fill(0);
  for (const [i, w] of Object.entries(weights)) v[Number(i)] = w;
  const norm = Math.hypot(...v);
  return v.map((x) => x / norm);
}

/** Deterministic pseudo-random unit vector (mulberry32) so cosine ranking is reproducible. */
export function fakeVector(seed: number): number[] {
  let a = seed >>> 0;
  const next = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296 - 0.5;
  };
  const v = Array.from({ length: DIMS }, next);
  const norm = Math.hypot(...v);
  return v.map((x) => x / norm);
}

const vectorText = (v: number[]): string => `[${v.join(",")}]`;
export const hashOf = (content: string): string => createHash("sha256").update(content).digest("hex").slice(0, 32);

export type SeedChunk = {
  content: string;
  prefix?: string;
  lang?: "en" | "hi" | "mixed";
  kind?: "text" | "table";
  flagged?: boolean;
  embedding?: number[];
  pageStart?: number | null;
  pageEnd?: number | null;
  headingPath?: string[];
};

export type SeededDocument = { documentId: string; versionId: string; hashes: string[] };

/**
 * Inserts documents -> document_versions -> (documents.active_version_id) -> chunk_contents -> version_chunks for the
 * current user. `active: false` leaves active_version_id unset (a version that is not the live one).
 */
export async function seedDocument(
  tx: UserTx,
  opts: {
    title: string;
    chunks: SeedChunk[];
    status?: string;
    active?: boolean;
    stats?: Record<string, unknown>;
    documentId?: string;
    versionNo?: number;
  },
): Promise<SeededDocument> {
  const documentId = opts.documentId ?? randomUUID();
  const versionId = randomUUID();
  const { client, userId } = tx;
  if (!opts.documentId) {
    await client.query("INSERT INTO documents (id, user_id, title) VALUES ($1, $2, $3)", [
      documentId,
      userId,
      opts.title,
    ]);
  }
  await client.query(
    `INSERT INTO document_versions (id, document_id, user_id, version_no, file_key, file_name, sha256, mime, bytes, pages, status, stats)
     VALUES ($1, $2, $3, $4, $5, 'f.pdf', $6, 'application/pdf', 1, 1, $7, $8::jsonb)`,
    [
      versionId,
      documentId,
      userId,
      opts.versionNo ?? 1,
      `users/${userId}/docs/${documentId}/${versionId}`,
      randomUUID().replaceAll("-", "").padEnd(64, "0"),
      opts.status ?? "ready",
      JSON.stringify(opts.stats ?? {}),
    ],
  );
  if (opts.active ?? true) {
    await client.query("UPDATE documents SET active_version_id = $1 WHERE id = $2", [versionId, documentId]);
  }
  const hashes: string[] = [];
  for (const [ordinal, c] of opts.chunks.entries()) {
    const hash = hashOf(`${userId}|${versionId}|${ordinal}|${c.content}`);
    hashes.push(hash);
    await client.query(
      `INSERT INTO chunk_contents (user_id, hash, embed_model, kind, lang, content, prefix, flagged, embedding)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::halfvec)`,
      [
        userId,
        hash,
        EMBED_MODEL,
        c.kind ?? "text",
        c.lang ?? "en",
        c.content,
        c.prefix ?? opts.title,
        c.flagged ?? false,
        vectorText(c.embedding ?? fakeVector(ordinal + 1)),
      ],
    );
    await client.query(
      `INSERT INTO version_chunks (version_id, user_id, ordinal, content_hash, page_start, page_end, heading_path, confidence)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'high')`,
      [versionId, userId, ordinal, hash, c.pageStart ?? 1, c.pageEnd ?? 1, c.headingPath ?? ["Doc"]],
    );
  }
  return { documentId, versionId, hashes };
}

/** A word of the filler vocabulary used by seedBulk (2,000 words, each in roughly 70 of 12,000 chunks). */
export const vocabWord = (i: number): string => createHash("md5").update(String(i)).digest("hex").slice(0, 7);

/** `count` filler chunks in one active document, set-based so 12,000 rows seed in seconds. Seeded random vectors. */
export async function seedBulk(tx: UserTx, title: string, count: number, common = ""): Promise<SeededDocument> {
  const documentId = randomUUID();
  const versionId = randomUUID();
  const { client, userId } = tx;
  await client.query("INSERT INTO documents (id, user_id, title) VALUES ($1, $2, $3)", [documentId, userId, title]);
  await client.query(
    `INSERT INTO document_versions (id, document_id, user_id, version_no, file_key, file_name, sha256, mime, bytes, pages, status)
     VALUES ($1, $2, $3, 1, 'k', 'f.pdf', $4, 'application/pdf', 1, 1, 'ready')`,
    [versionId, documentId, userId, randomUUID().replaceAll("-", "").padEnd(64, "0")],
  );
  await client.query("UPDATE documents SET active_version_id = $1 WHERE id = $2", [versionId, documentId]);
  await client.query("SELECT setseed(0.42)");
  await client.query(
    `INSERT INTO chunk_contents (user_id, hash, embed_model, kind, lang, content, prefix, flagged, embedding)
     SELECT $1, md5($2 || n::text), $3, 'text', 'en',
            'Filler ref-' || n || ' ' || (SELECT string_agg(substr(md5(((n * j) % 2000)::text), 1, 7), ' ') FROM generate_series(1, 12) AS j) || ' ' || $6::text,
            $4, false, (SELECT array_agg(random() - 0.5) FROM generate_series(1, ${DIMS}) WHERE n > 0)::halfvec
     FROM generate_series(1, $5::int) AS n`,
    [userId, versionId, EMBED_MODEL, title, count, common],
  );
  await client.query(
    `INSERT INTO version_chunks (version_id, user_id, ordinal, content_hash, page_start, page_end, heading_path, confidence)
     SELECT $1, $2, n - 1, md5($3 || n::text), 1, 1, ARRAY['Bulk'], 'high' FROM generate_series(1, $4::int) AS n`,
    [versionId, userId, versionId, count],
  );
  return { documentId, versionId, hashes: [] };
}
