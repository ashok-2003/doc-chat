// What the user has used: counts for the upload limits (LIMITS.user) and the AI usage ledger.
import { PROCESSING_STATUSES } from "@doc-chat/shared";
import { aiUsage } from "../schema.js";
import type { UserTx } from "../with-user.js";

/**
 * documents: the user's documents (one whose only version failed still counts until it is deleted); bytes: the size of
 * every version neither replaced nor failed (the files of both are purged); processing: versions in
 * PROCESSING_STATUSES. createUpload checks the limits against these counts.
 */
export async function usageCounts(tx: UserTx): Promise<{ documents: number; bytes: number; processing: number }> {
  const { rows } = await tx.client.query<{ documents: number; bytes: string; processing: number }>(
    `SELECT (SELECT count(*) FROM documents)::int AS documents,
            (SELECT coalesce(sum(bytes), 0) FROM document_versions
             WHERE status NOT IN ('superseded', 'failed'))::bigint AS bytes,
            (SELECT count(*) FROM document_versions WHERE status = ANY($1::text[]))::int AS processing`,
    [[...PROCESSING_STATUSES]],
  );
  const row = rows[0]!;
  return { documents: row.documents, bytes: Number(row.bytes), processing: row.processing };
}

/** One AI call's tokens and cost. */
export async function insertAiUsage(
  tx: UserTx,
  u: { kind: string; model: string; inputTokens: number; outputTokens: number; costUsd: number },
): Promise<void> {
  await tx.db.insert(aiUsage).values({ userId: tx.userId, ...u });
}
