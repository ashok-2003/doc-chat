// The safety net for lost jobs: every 15 minutes, re-sends ingest for versions that are still being processed but have
// no live job. Ingest is idempotent and lock-guarded, so a duplicate does no harm. A version waiting for the reading
// budget is re-sent only once its resumeAt has passed with no job left for it.
import { withUser } from "@doc-chat/db";
import { PROCESSING_STATUSES } from "@doc-chat/shared";
import type { IngestDeps } from "./ingest.js";

export const SWEEP_QUEUE = "sweep-ingest";
export const SWEEP_CRON = "*/15 * * * *";
/** A version whose latest job ended less than this long ago is not stuck yet. */
export const STUCK_AFTER_MS = 60 * 60 * 1000;

// A paused version counts once its resumeAt has passed: its resume job is gone, or it would be waiting (live) still.
// A version waiting for the user's decision (needs_decision) is not stuck: it waits for the user, not for a job.
const STUCK_STATUSES = PROCESSING_STATUSES.filter((s) => s !== "needs_decision");
const UUID = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";

/** Returns how many ingest jobs it re-sent. Reads job data (ids only) from pg-boss: row-level security hides other users' versions, so each user's versions are checked as that user. */
export async function sweepStuckIngests(
  deps: Pick<IngestDeps, "pool" | "enqueue" | "log">,
  now: () => Date = () => new Date(),
): Promise<number> {
  const cutoff = new Date(now().getTime() - STUCK_AFTER_MS);
  // Versions whose every ingest job is over (the last ended before the cutoff) and none is waiting, running or retrying.
  const { rows } = await deps.pool.query<{ userId: string; versionIds: string[] }>(
    `WITH ended AS (
       SELECT data->>'userId' AS user_id, data->>'versionId' AS version_id,
              max(coalesce(completed_on, created_on)) AS last_end
       FROM pgboss.job
       WHERE name = 'ingest' AND state IN ('completed', 'failed', 'cancelled')
         AND data->>'userId' ~ $2 AND data->>'versionId' ~ $2
       GROUP BY 1, 2
     )
     SELECT e.user_id AS "userId", array_agg(e.version_id) AS "versionIds"
     FROM ended e
     WHERE e.last_end < $1
       AND NOT EXISTS (
         SELECT 1 FROM pgboss.job l
         WHERE l.name = 'ingest' AND l.state IN ('created', 'retry', 'active') AND l.data->>'versionId' = e.version_id)
     GROUP BY e.user_id`,
    [cutoff, UUID],
  );
  let sent = 0;
  for (const { userId, versionIds } of rows) {
    sent += await withUser(deps.pool, userId, async (tx) => {
      const { rows: stuck } = await tx.client.query<{ id: string }>(
        `SELECT id FROM document_versions
         WHERE id = ANY($1::uuid[]) AND status = ANY($2::text[])
           AND (status <> 'waiting_budget' OR (stats->>'resumeAt')::timestamptz <= $3)`,
        [versionIds, STUCK_STATUSES, now()],
      );
      for (const { id } of stuck) await deps.enqueue(tx, "ingest", { userId, versionId: id });
      return stuck.length;
    });
  }
  if (sent > 0) deps.log?.("sweep_requeued", { versions: sent });
  return sent;
}
