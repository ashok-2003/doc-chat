// The user's corpus: its revision (part of every cache key) and the garbage collection of cached page parses and chunk
// contents that no version uses any more.
//
// Lock order, to keep concurrent uploads, ingests, switches and deletes free of deadlocks: a documents row, then
// document_versions rows, then the user's users_corpus row ("the corpus lock"). activateVersion and deleteDocument lock
// the document first, so call each in its own transaction, or before anything in that transaction locks one of the
// document's versions (writing its chunks or pages, or setVersionState).
import { usersCorpus } from "../schema.js";
import type { UserTx } from "../with-user.js";

/** The user's corpus revision: 0 until the first version switch or delete. */
export async function getCorpusRev(tx: UserTx): Promise<number> {
  const [row] = await tx.db.select({ rev: usersCorpus.rev }).from(usersCorpus);
  return row?.rev ?? 0;
}

/**
 * Holds the corpus lock (the user's users_corpus row) until the transaction ends, revision unchanged. An upsert, so it
 * locks even when the row is missing: it creates it, and a concurrent transaction creating the same row makes it wait.
 */
export async function lockCorpus(tx: UserTx): Promise<void> {
  await tx.client.query(
    `INSERT INTO users_corpus (user_id) VALUES ($1)
     ON CONFLICT (user_id) DO UPDATE SET rev = users_corpus.rev`,
    [tx.userId],
  );
}

/**
 * Ends a change that took chunks or pages out of the corpus (activateVersion, deleteDocument): bumps the corpus
 * revision, which takes the corpus lock (and creates the row if it is missing), then deletes this user's chunk_contents
 * that no version_chunks row uses and page_parses that no version_pages row uses. Versions of every status count,
 * queued and processing ones included, so content an ingest has written stays.
 *
 * Safe against concurrent ingests, given the worker's side of the contract:
 * - Page parses: an ingest writes a version's version_pages (writeVersionPages) as soon as it knows the page hashes,
 *   before it looks up or stores page parses, so a parse it uses is referenced. It calls putPageParses in a
 *   transaction that also writes to the version (writeVersionPages, or setVersionState returning true) and rolls back
 *   when the version is gone, so a deleted version never leaves parses behind. A parse collected while an ingest reads
 *   it costs one re-read: the page cache is only a cache.
 * - Chunk contents: an ingest writes chunk_contents and version_chunks in one transaction (putChunkContents, then
 *   writeVersionChunks), so a chunk it embedded is referenced the moment it becomes visible. A chunk it found cached
 *   (existingChunkHashes) and did not embed could be collected before its version_chunks row commits; so
 *   writeVersionChunks takes the corpus lock after writing and checks every chunk it points at is still stored. The
 *   bump below takes the same lock before the deletes run, so they either see the committed version_chunks rows or
 *   finish first, in which case the check fails (MissingChunkContentError), nothing is kept, and the job's retry
 *   embeds the chunk again.
 */
export async function bumpRevAndCollectGarbage(tx: UserTx): Promise<void> {
  await tx.client.query(
    `INSERT INTO users_corpus (user_id, rev) VALUES ($1, 1)
     ON CONFLICT (user_id) DO UPDATE SET rev = users_corpus.rev + 1`,
    [tx.userId],
  );
  await tx.client.query(
    `DELETE FROM chunk_contents cc
     WHERE cc.user_id = $1
       AND NOT EXISTS (SELECT 1 FROM version_chunks vc WHERE vc.user_id = cc.user_id AND vc.content_hash = cc.hash)`,
    [tx.userId],
  );
  await tx.client.query(
    `DELETE FROM page_parses pp
     WHERE pp.user_id = $1
       AND NOT EXISTS (SELECT 1 FROM version_pages vp WHERE vp.user_id = pp.user_id AND vp.page_hash = pp.page_hash)`,
    [tx.userId],
  );
}
