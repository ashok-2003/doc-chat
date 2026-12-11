// The version switch (spec §9, R3): in one transaction a document's new version becomes the one retrieval reads and
// the old one stops being searchable, so a question sees all of the old version or all of the new, never a mix.
import type { Enqueue } from "../queue.js";
import type { UserTx } from "../with-user.js";
import { bumpRevAndCollectGarbage } from "./corpus.js";
import { NotFoundError } from "./errors.js";

/**
 * Makes `versionId` its document's active version, status "ready". The version it replaces, if any, becomes
 * "superseded" (its row stays for version history; answers that cited it keep their citations) and loses its chunks and
 * page list; the cached content nothing uses any more is collected, the corpus revision is bumped, and the old file is
 * queued for purging. Activating the active version again replaces nothing. Throws NotFoundError when the version is
 * missing or already superseded. Locks the document first: see the lock order in corpus.ts.
 */
export async function activateVersion(
  tx: UserTx,
  enqueue: Enqueue,
  versionId: string,
): Promise<{ supersededVersionId: string | null }> {
  const { rows: found } = await tx.client.query<{ document_id: string }>(
    "SELECT document_id FROM document_versions WHERE id = $1",
    [versionId],
  );
  if (!found[0]) throw new NotFoundError();
  const documentId = found[0].document_id;

  const { rows: locked } = await tx.client.query<{ active_version_id: string | null }>(
    "SELECT active_version_id FROM documents WHERE id = $1 FOR UPDATE",
    [documentId],
  );
  if (!locked[0]) throw new NotFoundError();
  // Read again under the document lock: every switch or delete of this document takes it first.
  const { rowCount: live } = await tx.client.query(
    "SELECT 1 FROM document_versions WHERE id = $1 AND status <> 'superseded'",
    [versionId],
  );
  if (!live) throw new NotFoundError();

  const previous = locked[0].active_version_id;
  const superseded = previous !== null && previous !== versionId ? previous : null;
  let oldFileKey: string | undefined;
  if (superseded) {
    const { rows } = await tx.client.query<{ file_key: string }>(
      "UPDATE document_versions SET status = 'superseded', superseded_at = now() WHERE id = $1 RETURNING file_key",
      [superseded],
    );
    oldFileKey = rows[0]!.file_key;
    await tx.client.query("DELETE FROM version_chunks WHERE version_id = $1", [superseded]);
    await tx.client.query("DELETE FROM version_pages WHERE version_id = $1", [superseded]);
  }
  await tx.client.query("UPDATE documents SET active_version_id = $1 WHERE id = $2", [versionId, documentId]);
  await tx.client.query("UPDATE document_versions SET status = 'ready' WHERE id = $1", [versionId]);

  await bumpRevAndCollectGarbage(tx);
  if (oldFileKey !== undefined) await enqueue(tx, "purge-files", { userId: tx.userId, keys: [oldFileKey] });
  return { supersededVersionId: superseded };
}
