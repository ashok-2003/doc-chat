// Shared setup for the document lifecycle tests (documents, activate, delete): a runtime pool, a started pg-boss with
// its enqueue, upload inputs, and a fake ingest that writes a version's pages and chunks through the repo functions.
import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import { PgBoss } from "pg-boss";
import { inject } from "vitest";
import {
  createEnqueue,
  createPool,
  createUpload,
  putChunkContents,
  putPageParses,
  writeVersionChunks,
  writeVersionPages,
  type Enqueue,
  type QueueName,
  type UserTx,
} from "../src/index.js";

export const EMBED_MODEL = "test-embed";
export const PARSER_VERSION = "test-parser";

export type Lifecycle = { pool: pg.Pool; boss: PgBoss; enqueue: Enqueue; stop(): Promise<void> };

export async function startLifecycle(): Promise<Lifecycle> {
  const runtimeUrl = inject("runtimeUrl");
  const pool = createPool(runtimeUrl, 4);
  const boss = new PgBoss({ connectionString: runtimeUrl, migrate: false, supervise: false, schedule: false });
  await boss.start();
  return {
    pool,
    boss,
    enqueue: createEnqueue(boss),
    stop: async () => {
      await boss.stop({ graceful: false });
      await pool.end();
    },
  };
}

/** A fake SHA-256 per name. */
export const sha = (name: string): string => createHash("sha256").update(name).digest("hex");

export type UploadInput = Parameters<typeof createUpload>[2];

/** Upload input for a new file (a fresh sha256 unless overridden). */
export const fileInput = (title: string, overrides: Partial<UploadInput> = {}): UploadInput => ({
  title,
  fileName: `${title}.pdf`,
  fileKey: `files/${randomUUID()}`,
  sha256: sha(randomUUID()),
  mime: "application/pdf",
  bytes: 1024,
  pages: 3,
  ...overrides,
});

/** A fake 1536-dimension embedding. */
export const vector = (seed: number): number[] => Array.from({ length: 1536 }, (_, i) => ((i + seed) % 10) / 10);

/** The text a fake chunk with this hash holds. */
export const chunkText = (hash: string): string => `Text of ${hash}`;

/** What a finished ingest writes for a version: its pages (and their parses) and its chunks (and their contents). */
export async function fakeIngest(
  tx: UserTx,
  versionId: string,
  content: { pages: string[]; chunks: string[] },
): Promise<void> {
  await writeVersionPages(
    tx,
    versionId,
    content.pages.map((pageHash, i) => ({ pageNo: i + 1, pageHash })),
  );
  await putPageParses(
    tx,
    content.pages.map((pageHash) => ({
      pageHash,
      parserVersion: PARSER_VERSION,
      markdown: `Page ${pageHash}`,
      confidence: "high",
      source: "text_layer",
    })),
  );
  await putChunkContents(
    tx,
    content.chunks.map((hash, i) => ({
      hash,
      embedModel: EMBED_MODEL,
      kind: "text",
      lang: "en",
      content: chunkText(hash),
      prefix: "Contract",
      flagged: false,
      embedding: vector(i),
    })),
  );
  await writeVersionChunks(
    tx,
    versionId,
    content.chunks.map((contentHash, ordinal) => ({
      ordinal,
      contentHash,
      pageStart: 1,
      pageEnd: 1,
      headingPath: ["Contract"],
      confidence: "high",
    })),
  );
}

/** Jobs of `queue` whose data names this user. */
export const jobsFor = async (boss: PgBoss, queue: QueueName, userId: string) =>
  (await boss.findJobs<Record<string, unknown>>(queue, { data: { userId } })).map((job) => job.data);

/** Rows of `table` this user can see, optionally only those whose `column` is `value`. */
export async function countRows(tx: UserTx, table: string, where?: { column: string; values: string[] }) {
  const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
  const { rows } = where
    ? await tx.client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ${quote(table)} WHERE ${quote(where.column)}::text = ANY($1::text[])`,
        [where.values],
      )
    : await tx.client.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${quote(table)}`);
  return rows[0]!.n;
}
