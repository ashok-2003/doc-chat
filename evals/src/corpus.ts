// Puts the golden corpus into the local database under the fixed eval user. Idempotent: a document that already has an
// active version is left alone, so re-runs reuse the ingested corpus and only the first run pays for page reading.
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { createMemoryStore } from "@doc-chat/api/object-store";
import { createUpload, ensureUser, listDocuments, withUser, type Enqueue } from "@doc-chat/db";
import { ingestVersion, type IngestDeps } from "@doc-chat/worker/ingest";
import type { Pool } from "pg";
import { CORPUS_DIR, corpusDocuments } from "./schema.js";

/** Every eval document and conversation belongs to this user; nothing else is ever read or written. */
export const EVAL_USER_ID = "00000000-0000-4000-8000-0000e7a1e7a1";

const MIME: Record<string, string> = {
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".md": "text/markdown",
};

/** The upload is already queued by createUpload's caller; the eval ingests in-process, so nothing is sent to pg-boss. */
const noQueue: Enqueue = async () => {};

export type CorpusDeps = Pick<IngestDeps, "pool" | "ai" | "spend" | "log">;

/**
 * Ingests every corpus file that is not searchable yet. Returns the file names it ingested and those whose ingest did not
 * finish ("failed", "paused", ...): the caller decides whether that is acceptable (fake providers cannot read a scan).
 */
export async function ensureCorpus(deps: CorpusDeps): Promise<{ ingested: string[]; unfinished: string[] }> {
  const { pool } = deps;
  await ensureUser(pool, EVAL_USER_ID);
  const have = await withUser(pool, EVAL_USER_ID, (tx) => listDocuments(tx));
  const store = createMemoryStore();
  const ingested: string[] = [];
  const unfinished: string[] = [];
  for (const name of corpusDocuments()) {
    const existing = have.find((d) => d.title === name);
    if (existing?.active) continue;
    const bytes = new Uint8Array(await readFile(join(CORPUS_DIR, name)));
    const mime = MIME[extname(name)] ?? "application/octet-stream";
    const fileKey = `eval/${randomUUID()}`;
    await store.put(fileKey, bytes, mime);
    const created = await withUser(pool, EVAL_USER_ID, (tx) =>
      createUpload(tx, noQueue, {
        documentId: existing?.id, // a failed earlier attempt: a new version of the same document
        title: name,
        fileName: name,
        fileKey,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        mime,
        bytes: bytes.length,
        pages: null,
      }),
    );
    const outcome = await ingestVersion(
      { ...deps, store, enqueue: noQueue },
      { userId: EVAL_USER_ID, versionId: created.versionId },
    );
    (outcome === "done" ? ingested : unfinished).push(name);
  }
  return { ingested, unfinished };
}

export async function documentTitles(pool: Pool): Promise<string[]> {
  return (await withUser(pool, EVAL_USER_ID, (tx) => listDocuments(tx))).filter((d) => d.active).map((d) => d.title);
}
