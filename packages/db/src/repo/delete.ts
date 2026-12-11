// "When I delete something, I expect it to be gone" (R6, spec §9 and §11): the document, every version, their pages,
// chunks and citations, the cached content only they used, and the answers built from them, in one transaction.
import type { Enqueue } from "../queue.js";
import type { UserTx } from "../with-user.js";
import { bumpRevAndCollectGarbage } from "./corpus.js";

/**
 * Deletes the document and everything derived from it, then queues its files (every version's) for purging. Each
 * answer that cited it loses its text (content null, status "source_deleted") and all its citations, those of other
 * documents too, since the answer as a whole relied on the deleted one; the questions stay. Returns false, changing
 * nothing, when this user has no such document. Locks the document first: see the lock order in corpus.ts.
 */
export async function deleteDocument(tx: UserTx, enqueue: Enqueue, documentId: string): Promise<boolean> {
  const { rowCount } = await tx.client.query("SELECT 1 FROM documents WHERE id = $1 FOR UPDATE", [documentId]);
  if (!rowCount) return false;

  const { rows: files } = await tx.client.query<{ file_key: string }>(
    "SELECT file_key FROM document_versions WHERE document_id = $1 ORDER BY version_no",
    [documentId],
  );

  const { rows: redacted } = await tx.client.query<{ id: string }>(
    `UPDATE messages SET content = NULL, status = 'source_deleted'
     WHERE role = 'assistant' AND id IN (SELECT message_id FROM citations WHERE document_id = $1)
     RETURNING id`,
    [documentId],
  );
  // citations.version_id has no foreign key, so citations go explicitly rather than by cascade.
  if (redacted.length > 0) {
    await tx.client.query("DELETE FROM citations WHERE message_id = ANY($1::uuid[])", [redacted.map((m) => m.id)]);
  }

  // Cascades to document_versions, and from there to version_pages and version_chunks; and to citations.
  await tx.client.query("DELETE FROM documents WHERE id = $1", [documentId]);
  await bumpRevAndCollectGarbage(tx);
  await enqueue(tx, "purge-files", { userId: tx.userId, keys: files.map((f) => f.file_key) });
  return true;
}
