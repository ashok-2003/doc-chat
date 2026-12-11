// What an ingest reads and writes: the page cache (page_parses), the chunk and embedding cache (chunk_contents), and a
// version's pages and chunks. Caches are per user; see bumpRevAndCollectGarbage (corpus.ts) for the order an ingest
// writes in, which keeps garbage collection from removing what it uses.
import { eq } from "drizzle-orm";
import { chunkContents, pageParses, versionChunks, versionPages } from "../schema.js";
import type { UserTx } from "../with-user.js";
import { lockCorpus } from "./corpus.js";
import { MissingChunkContentError } from "./errors.js";

type Confidence = "high" | "low";
type ParseSource = "text_layer" | "ai";

/** Rows per INSERT, far below Postgres's 65,535 bound parameters for the widest table here. */
const BATCH = 500;

function* batches<T>(rows: T[]): Generator<T[]> {
  for (let start = 0; start < rows.length; start += BATCH) yield rows.slice(start, start + BATCH);
}

/** Cached page parses for these page hashes and parser version, by page hash. */
export async function getPageParses(
  tx: UserTx,
  hashes: string[],
  parserVersion: string,
): Promise<Map<string, { markdown: string; confidence: Confidence; source: ParseSource }>> {
  if (hashes.length === 0) return new Map();
  const { rows } = await tx.client.query<{
    page_hash: string;
    markdown: string;
    confidence: Confidence;
    source: ParseSource;
  }>(
    `SELECT page_hash, markdown, confidence, source FROM page_parses
     WHERE parser_version = $2 AND page_hash = ANY($1::text[])`,
    [hashes, parserVersion],
  );
  return new Map(rows.map((r) => [r.page_hash, { markdown: r.markdown, confidence: r.confidence, source: r.source }]));
}

/** Caches page parses; a page already cached for the same parser version keeps its first parse. */
export async function putPageParses(
  tx: UserTx,
  rows: { pageHash: string; parserVersion: string; markdown: string; confidence: Confidence; source: ParseSource }[],
): Promise<void> {
  for (const batch of batches(rows)) {
    await tx.db
      .insert(pageParses)
      .values(batch.map((r) => ({ userId: tx.userId, ...r })))
      .onConflictDoNothing();
  }
}

/** Replaces the version's page list (page number → page hash). */
export async function writeVersionPages(
  tx: UserTx,
  versionId: string,
  pages: { pageNo: number; pageHash: string }[],
): Promise<void> {
  await tx.db.delete(versionPages).where(eq(versionPages.versionId, versionId));
  for (const batch of batches(pages)) {
    await tx.db.insert(versionPages).values(batch.map((p) => ({ versionId, userId: tx.userId, ...p })));
  }
}

/** The hashes among `hashes` already embedded with `embedModel`. */
export async function existingChunkHashes(tx: UserTx, hashes: string[], embedModel: string): Promise<Set<string>> {
  if (hashes.length === 0) return new Set();
  const { rows } = await tx.client.query<{ hash: string }>(
    "SELECT hash FROM chunk_contents WHERE embed_model = $2 AND hash = ANY($1::text[])",
    [hashes, embedModel],
  );
  return new Set(rows.map((r) => r.hash));
}

/** Caches chunk contents with their embeddings; a chunk already cached for the same model keeps its first row. */
export async function putChunkContents(
  tx: UserTx,
  rows: {
    hash: string;
    embedModel: string;
    kind: "text" | "table";
    lang: "en" | "hi" | "mixed";
    content: string;
    prefix: string;
    flagged: boolean;
    embedding: number[];
  }[],
): Promise<void> {
  for (const batch of batches(rows)) {
    await tx.db
      .insert(chunkContents)
      .values(batch.map((r) => ({ userId: tx.userId, ...r })))
      .onConflictDoNothing();
  }
}

/**
 * Replaces the version's chunk list (delete, then insert, so a retried job writes the same rows). Write the chunks'
 * contents first (putChunkContents, same transaction). Then takes the corpus lock and checks that every chunk points at
 * stored content, throwing MissingChunkContentError if not: a cached chunk may have been garbage-collected since the
 * ingest looked it up (see bumpRevAndCollectGarbage).
 */
export async function writeVersionChunks(
  tx: UserTx,
  versionId: string,
  rows: {
    ordinal: number;
    contentHash: string;
    pageStart: number | null;
    pageEnd: number | null;
    headingPath: string[];
    confidence: Confidence;
  }[],
): Promise<void> {
  await tx.db.delete(versionChunks).where(eq(versionChunks.versionId, versionId));
  if (rows.length === 0) return;
  for (const batch of batches(rows)) {
    await tx.db.insert(versionChunks).values(batch.map((r) => ({ versionId, userId: tx.userId, ...r })));
  }
  await lockCorpus(tx);
  const { rowCount } = await tx.client.query(
    `SELECT 1 FROM version_chunks vc
     WHERE vc.version_id = $1
       AND NOT EXISTS (SELECT 1 FROM chunk_contents cc WHERE cc.user_id = vc.user_id AND cc.hash = vc.content_hash)
     LIMIT 1`,
    [versionId],
  );
  if (rowCount) throw new MissingChunkContentError();
}
