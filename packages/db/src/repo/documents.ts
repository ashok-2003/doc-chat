// Documents and their versions: the upload checks (spec §7), the document list, and the version state the worker
// reads and moves along.
import { randomUUID } from "node:crypto";
import {
  LIMITS,
  PROCESSING_STATUSES,
  RAG,
  type DocumentDto,
  type VersionDto,
  type VersionStats,
  type VersionStatus,
} from "@doc-chat/shared";
import { asc, desc, eq } from "drizzle-orm";
import type { Enqueue } from "../queue.js";
import { documents, documentVersions } from "../schema.js";
import type { UserTx } from "../with-user.js";
import { DuplicateError, NotFoundError, QuotaError, VersionInProgressError } from "./errors.js";
import { usageCounts } from "./usage.js";

type VersionRow = typeof documentVersions.$inferSelect;

const toVersionDto = (v: VersionRow): VersionDto => ({
  id: v.id,
  versionNo: v.versionNo,
  fileName: v.fileName,
  mime: v.mime,
  bytes: v.bytes,
  pages: v.pages,
  status: v.status,
  error: v.error,
  stats: v.stats as VersionStats,
  createdAt: v.createdAt.toISOString(),
});

/**
 * Records an uploaded file as a new document titled `title` (no documentId) or a new version of one (which keeps its
 * title), status "queued", and queues its ingest in the same transaction (job data: ids only). Checks, in order: the
 * same file is already a live version (DuplicateError); the document is missing (NotFoundError) or still processing a
 * version (VersionInProgressError); then the user's limits (QuotaError). The user's row is locked first, so one user's
 * uploads are checked and inserted one at a time.
 */
export async function createUpload(
  tx: UserTx,
  enqueue: Enqueue,
  i: {
    documentId?: string;
    title: string;
    fileName: string;
    fileKey: string;
    sha256: string;
    mime: string;
    bytes: number;
    pages: number | null;
  },
): Promise<{ documentId: string; versionId: string; versionNo: number }> {
  await tx.client.query("SELECT 1 FROM users WHERE id = $1 FOR UPDATE", [tx.userId]);

  // The predicate of the unique index document_versions_user_sha256_live_unique, checked here so the insert can't fail.
  const { rows: same } = await tx.client.query<{ title: string; versionNo: number }>(
    `SELECT d.title, v.version_no AS "versionNo"
     FROM document_versions v JOIN documents d ON d.id = v.document_id
     WHERE v.sha256 = $1 AND v.status NOT IN ('superseded', 'failed')
     LIMIT 1`,
    [i.sha256],
  );
  if (same[0]) throw new DuplicateError(same[0]);

  let versionNo = 1;
  if (i.documentId) {
    // FOR SHARE: a delete or version switch of this document waits for this upload.
    const { rowCount } = await tx.client.query("SELECT 1 FROM documents WHERE id = $1 FOR SHARE", [i.documentId]);
    if (!rowCount) throw new NotFoundError();
    const { rows } = await tx.client.query<{ next: number; processing: number }>(
      `SELECT coalesce(max(version_no), 0)::int + 1 AS next,
              (count(*) FILTER (WHERE status = ANY($2::text[])))::int AS processing
       FROM document_versions WHERE document_id = $1`,
      [i.documentId, [...PROCESSING_STATUSES]],
    );
    if (rows[0]!.processing > 0) throw new VersionInProgressError();
    versionNo = rows[0]!.next;
  }

  const usage = await usageCounts(tx);
  if (!i.documentId && usage.documents >= LIMITS.user.maxDocuments) throw new QuotaError("quota_documents");
  if (usage.bytes + i.bytes > LIMITS.user.maxTotalBytes) throw new QuotaError("quota_storage");
  if (usage.processing >= LIMITS.user.maxProcessing) throw new QuotaError("too_many_processing");

  const documentId = i.documentId ?? randomUUID();
  const versionId = randomUUID();
  if (!i.documentId) {
    await tx.db.insert(documents).values({ id: documentId, userId: tx.userId, title: i.title });
  }
  await tx.db.insert(documentVersions).values({
    id: versionId,
    documentId,
    userId: tx.userId,
    versionNo,
    fileKey: i.fileKey,
    fileName: i.fileName,
    sha256: i.sha256,
    mime: i.mime,
    bytes: i.bytes,
    pages: i.pages,
    status: "queued",
  });
  await enqueue(tx, "ingest", { userId: tx.userId, versionId });
  return { documentId, versionId, versionNo };
}

/** The user's documents, newest first, each with its active version (null until one is ready) and its newest one. */
export async function listDocuments(tx: UserTx): Promise<DocumentDto[]> {
  const docs = await tx.db.select().from(documents).orderBy(desc(documents.createdAt), desc(documents.id));
  const versions = await tx.db.select().from(documentVersions).orderBy(asc(documentVersions.versionNo));
  const byDocument = new Map<string, VersionRow[]>();
  for (const v of versions) {
    const own = byDocument.get(v.documentId);
    if (own) own.push(v);
    else byDocument.set(v.documentId, [v]);
  }

  return docs.flatMap((d) => {
    const own = byDocument.get(d.id) ?? [];
    const latest = own.at(-1);
    if (!latest) return []; // A document is created with its first version, so this does not happen.
    const active = own.find((v) => v.id === d.activeVersionId);
    return [
      {
        id: d.id,
        title: d.title,
        createdAt: d.createdAt.toISOString(),
        active: active ? toVersionDto(active) : null,
        latest: toVersionDto(latest),
        versionCount: own.length,
      },
    ];
  });
}

/** One version with what the worker needs about it, or null if this user has no such version. */
export async function getVersion(
  tx: UserTx,
  versionId: string,
): Promise<(VersionDto & { documentId: string; title: string; fileKey: string; isActive: boolean }) | null> {
  const [row] = await tx.db
    .select({ version: documentVersions, title: documents.title, activeVersionId: documents.activeVersionId })
    .from(documentVersions)
    .innerJoin(documents, eq(documents.id, documentVersions.documentId))
    .where(eq(documentVersions.id, versionId));
  if (!row) return null;
  return {
    ...toVersionDto(row.version),
    documentId: row.version.documentId,
    title: row.title,
    fileKey: row.version.fileKey,
    isActive: row.activeVersionId === row.version.id,
  };
}

/**
 * Moves a version along: sets the status if given, merges `stats` into the stored stats (top-level keys replaced; `clearStats` keys then removed), and
 * sets or clears (null) the error if given. Returns false, changing nothing, when the version is gone (its document was
 * deleted) or, with `from`, when its status is not one of those: a guard so a stale job cannot move a finished, failed
 * or replaced version back to a processing status.
 */
export async function setVersionState(
  tx: UserTx,
  versionId: string,
  s: {
    status?: VersionStatus;
    stats?: Partial<VersionStats>;
    /** Stats keys to remove (for a key that has no "none" value, such as `partial`); applied after the merge. */
    clearStats?: readonly (keyof VersionStats)[];
    error?: string | null;
    from?: readonly VersionStatus[];
  },
): Promise<boolean> {
  const { rowCount } = await tx.client.query(
    `UPDATE document_versions
     SET status = coalesce($2::text, status),
         stats = (stats || $3::jsonb) - $7::text[],
         error = CASE WHEN $4::boolean THEN $5::text ELSE error END
     WHERE id = $1 AND ($6::text[] IS NULL OR status = ANY($6::text[]))`,
    [
      versionId,
      s.status ?? null,
      JSON.stringify(s.stats ?? {}),
      s.error !== undefined,
      s.error ?? null,
      s.from ? [...s.from] : null,
      [...(s.clearStats ?? [])],
    ],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * Among this user's other documents, the one whose active version holds the largest share of this version's pages
 * (by page hash), if that share is at least RAG.newVersionMatch; null otherwise or when the version has no pages
 * written yet. The share counts this version's pages, so an edited copy of a document scores near 1.
 */
export async function similarDocument(
  tx: UserTx,
  versionId: string,
): Promise<{ documentId: string; title: string; match: number } | null> {
  const { rows } = await tx.client.query<{ documentId: string; title: string; match: number }>(
    `WITH mine AS (
       SELECT vp.page_no, vp.page_hash, v.document_id
       FROM version_pages vp JOIN document_versions v ON v.id = vp.version_id
       WHERE vp.version_id = $1
     ), total AS (SELECT count(*)::float8 AS n FROM mine)
     SELECT d.id AS "documentId", d.title, (count(DISTINCT m.page_no) / (SELECT n FROM total))::float8 AS match
     FROM mine m
     JOIN documents d ON d.id <> m.document_id AND d.active_version_id IS NOT NULL
     JOIN version_pages theirs ON theirs.version_id = d.active_version_id AND theirs.page_hash = m.page_hash
     GROUP BY d.id, d.title, d.created_at
     ORDER BY match DESC, d.created_at, d.id
     LIMIT 1`,
    [versionId],
  );
  const best = rows[0];
  return best && best.match >= RAG.newVersionMatch ? best : null;
}

/**
 * Makes a version (uploaded as a document of its own) the next version of `documentId`: version_no = max + 1 there, and
 * the source document, which that leaves empty, is deleted. The file's bytes stay on the version, so quota use is
 * unchanged. NotFoundError when either is missing; VersionInProgressError when the target has another version being
 * processed. Locks the two documents in id order (see corpus.ts for the lock order).
 */
export async function moveVersionToDocument(tx: UserTx, versionId: string, documentId: string): Promise<void> {
  const { rows: found } = await tx.client.query<{ documentId: string }>(
    `SELECT document_id AS "documentId" FROM document_versions WHERE id = $1`,
    [versionId],
  );
  if (!found[0]) throw new NotFoundError();
  const sourceId = found[0].documentId;
  if (sourceId === documentId) return;
  const { rows: locked } = await tx.client.query<{ id: string }>(
    "SELECT id FROM documents WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE",
    [[sourceId, documentId]],
  );
  if (locked.length !== 2) throw new NotFoundError();
  const { rows } = await tx.client.query<{ next: number; processing: number }>(
    `SELECT coalesce(max(version_no), 0)::int + 1 AS next,
            (count(*) FILTER (WHERE status = ANY($2::text[])))::int AS processing
     FROM document_versions WHERE document_id = $1`,
    [documentId, [...PROCESSING_STATUSES]],
  );
  if (rows[0]!.processing > 0) throw new VersionInProgressError();
  await tx.client.query("UPDATE document_versions SET document_id = $2, version_no = $3 WHERE id = $1", [
    versionId,
    documentId,
    rows[0]!.next,
  ]);
  const { rows: left } = await tx.client.query("SELECT 1 FROM document_versions WHERE document_id = $1 LIMIT 1", [
    sourceId,
  ]);
  if (left.length === 0) await tx.client.query("DELETE FROM documents WHERE id = $1", [sourceId]);
}

/** One document's versions, newest first; null when this user has no such document. */
export async function listVersions(tx: UserTx, documentId: string): Promise<VersionDto[] | null> {
  const { rowCount } = await tx.client.query("SELECT 1 FROM documents WHERE id = $1", [documentId]);
  if (!rowCount) return null;
  const rows = await tx.db
    .select()
    .from(documentVersions)
    .where(eq(documentVersions.documentId, documentId))
    .orderBy(desc(documentVersions.versionNo));
  return rows.map(toVersionDto);
}

export class NotNeedingDecisionError extends Error {
  constructor() {
    super("This version is not waiting for a decision.");
    this.name = "NotNeedingDecisionError";
  }
}

/**
 * The user's answer for a version held as `needs_decision`: "replace" makes it the next version of the document it
 * resembles (stats.similarTo), "separate" keeps it as its own document. Either way the version goes back to "queued"
 * and its ingest is queued again (separate: with skipSimilarity), in this transaction. A per-version advisory lock
 * makes a double click wait, then find the version no longer waiting: NotNeedingDecisionError.
 */
export async function decideNewVersion(
  tx: UserTx,
  enqueue: Enqueue,
  versionId: string,
  action: "replace" | "separate",
): Promise<void> {
  await tx.client.query("SELECT pg_advisory_xact_lock(hashtext('doc-chat:decision'), hashtext($1))", [versionId]);
  const { rows } = await tx.client.query<{ status: VersionStatus; stats: VersionStats }>(
    "SELECT status, stats FROM document_versions WHERE id = $1",
    [versionId],
  );
  if (!rows[0]) throw new NotFoundError();
  if (rows[0].status !== "needs_decision") throw new NotNeedingDecisionError();
  if (action === "replace") {
    const target = rows[0].stats.similarTo?.documentId;
    if (!target) throw new NotFoundError();
    await moveVersionToDocument(tx, versionId, target);
  }
  const moved = await setVersionState(tx, versionId, {
    status: "queued",
    stats: { decision: action },
    clearStats: ["similarTo"],
    from: ["needs_decision"],
  });
  if (!moved) throw new NotNeedingDecisionError();
  await enqueue(tx, "ingest", {
    userId: tx.userId,
    versionId,
    ...(action === "separate" && { skipSimilarity: true }),
  });
}
