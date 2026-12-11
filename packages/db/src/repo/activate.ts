// The version switch (spec §9, R3): in one transaction a document's new version becomes the one retrieval reads and
// the old one stops being searchable, so a question sees all of the old version or all of the new, never a mix.
import { PROCESSING_STATUSES, type VersionStatus } from "@doc-chat/shared";
import type { Enqueue } from "../queue.js";
import type { UserTx } from "../with-user.js";
import { bumpRevAndCollectGarbage } from "./corpus.js";
import { NotFoundError, StaleVersionError } from "./errors.js";

type VersionState = { status: VersionStatus; versionNo: number; fileKey: string };

async function versionState(tx: UserTx, versionId: string): Promise<VersionState | undefined> {
  const { rows } = await tx.client.query<VersionState>(
    `SELECT status, version_no AS "versionNo", file_key AS "fileKey" FROM document_versions WHERE id = $1`,
    [versionId],
  );
  return rows[0];
}

/**
 * Makes `versionId` its document's active version, status "ready". The version it replaces, if any, becomes
 * "superseded" (its row stays for version history; answers that cited it keep their citations) and loses its chunks and
 * page list; the cached content nothing uses any more is collected, the corpus revision is bumped, and the old file is
 * queued for purging.
 *
 * - Only a version still being processed (PROCESSING_STATUSES) can be activated, and never over a newer active version:
 *   otherwise StaleVersionError, from a stale or duplicate job. NotFoundError when this user has no such version.
 * - Re-activating the active version: if it is "ready", nothing changes (no rev bump, no collection). If it is not (a
 *   partial version resumed after waiting for the reading budget, or a re-run that moved its status), its chunks may
 *   have changed, so it becomes "ready", the revision is bumped and garbage collected; nothing is superseded.
 *
 * Locks the document first: see the lock order in corpus.ts.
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
  const target = await versionState(tx, versionId);
  if (!target) throw new NotFoundError();

  const activeId = locked[0].active_version_id;
  const reactivating = activeId === versionId;
  if (reactivating && target.status === "ready") return { supersededVersionId: null };
  if (!PROCESSING_STATUSES.includes(target.status)) throw new StaleVersionError();
  const previous = activeId !== null && !reactivating ? await versionState(tx, activeId) : undefined;
  if (previous && previous.versionNo > target.versionNo) throw new StaleVersionError();

  if (previous) {
    await tx.client.query("UPDATE document_versions SET status = 'superseded', superseded_at = now() WHERE id = $1", [
      activeId,
    ]);
    await tx.client.query("DELETE FROM version_chunks WHERE version_id = $1", [activeId]);
    await tx.client.query("DELETE FROM version_pages WHERE version_id = $1", [activeId]);
  }
  if (!reactivating) {
    await tx.client.query("UPDATE documents SET active_version_id = $1 WHERE id = $2", [versionId, documentId]);
  }
  await tx.client.query("UPDATE document_versions SET status = 'ready' WHERE id = $1", [versionId]);

  await bumpRevAndCollectGarbage(tx);
  if (previous) await enqueue(tx, "purge-files", { userId: tx.userId, keys: [previous.fileKey] });
  return { supersededVersionId: previous ? activeId : null };
}
