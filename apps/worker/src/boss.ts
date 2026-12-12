// The worker's queue wiring. The worker's pg-boss connects as the migrator role, which owns the pgboss schema, so the
// supervision and maintenance pg-boss runs (expiring and retrying jobs, deleting old ones) can run its DDL. All user data
// goes through the runtime pool with withUser.
import { createEnqueue, type Enqueue } from "@doc-chat/db";
import { positiveIntFromEnv } from "@doc-chat/shared";
import { PgBoss } from "pg-boss";
import { z } from "zod";
import { GENERIC_FAILURE, pgCode } from "./errors.js";
import { failVersion, ingestVersion, type IngestDeps } from "./ingest.js";
import { purgeFiles } from "./purge.js";
import { SWEEP_CRON, SWEEP_QUEUE, sweepStuckIngests } from "./sweeper.js";

const IngestData = z.object({ userId: z.uuid(), versionId: z.uuid(), skipSimilarity: z.boolean().optional() });
const PurgeData = z.object({ userId: z.uuid(), keys: z.array(z.string()) });

export type WorkerLog = (event: string, fields: Record<string, string | number | undefined>) => void;
export type WorkerDeps = Omit<IngestDeps, "enqueue"> & {
  store: IngestDeps["store"] & { delete(keys: string[]): Promise<void> };
};

/** Error identity for logs: name and code only, never the message (database errors carry SQL parameters). */
const errorFields = (error: unknown): Record<string, string | undefined> => ({
  errName: error instanceof Error ? error.name : "unknown",
  errCode: pgCode(error),
});

/** How many ingests one worker runs at once: INGEST_CONCURRENCY, or 2. */
export const ingestConcurrency = (env: NodeJS.ProcessEnv = process.env): number =>
  positiveIntFromEnv(env.INGEST_CONCURRENCY, 2);

export async function startWorker(opts: {
  migratorUrl: string;
  deps: WorkerDeps;
  log: WorkerLog;
}): Promise<{ boss: PgBoss; enqueue: Enqueue; stop(): Promise<void> }> {
  const { log } = opts;
  const boss = new PgBoss({ connectionString: opts.migratorUrl, migrate: false, schedule: true });
  boss.on("error", (error) => log("queue_error", errorFields(error)));
  await boss.start();
  const enqueue = createEnqueue(boss);
  const deps: IngestDeps = { ...opts.deps, enqueue, log };

  // Queue-level settings: jobs are sent by the API without options, so these are what they run with.
  // deleteAfterSeconds: the stuck-ingest sweeper finds versions through the ingest job history, because forced row-level
  // security blocks a scan of document_versions across users. A completed or failed job must outlive any pause.
  await boss.updateQueue("ingest", {
    expireInSeconds: 1800,
    retryLimit: 3,
    retryDelay: 30,
    retryBackoff: true,
    deleteAfterSeconds: 30 * 24 * 60 * 60,
  });
  await boss.updateQueue("purge-files", { retryLimit: 5, retryDelay: 30, retryBackoff: true });

  await boss.work(
    "ingest",
    { batchSize: 1, localConcurrency: ingestConcurrency(), includeMetadata: true },
    async ([job]) => {
      if (!job) return;
      const parsed = IngestData.safeParse(job.data);
      if (!parsed.success) {
        log("ingest_bad_job", { jobId: job.id }); // retrying a job that has no usable ids would not help
        return;
      }
      const data = parsed.data;
      const started = Date.now();
      try {
        const outcome = await ingestVersion(deps, data);
        log("ingest_finished", { jobId: job.id, versionId: data.versionId, outcome, ms: Date.now() - started });
      } catch (error) {
        if (job.retryCount < job.retryLimit) {
          log("ingest_retry", {
            jobId: job.id,
            versionId: data.versionId,
            attempt: job.retryCount + 1,
            ...errorFields(error),
          });
          // pg-boss stores the thrown error (message, stack and any enumerable fields) in pgboss.job.output, outside row-level
          // security and past the document's deletion. A database error carries the query's parameters, which hold document
          // text: only the Postgres code (or the error's name) goes on to the queue. The log line above has the same two fields.
          // eslint-disable-next-line preserve-caught-error -- a cause would be stored in the job output with its text
          throw new Error(pgCode(error) ?? (error instanceof Error ? error.name : "UnknownError"));
        }
        const outcome = await failVersion(deps, data, GENERIC_FAILURE);
        log("ingest_gave_up", { jobId: job.id, versionId: data.versionId, outcome, ...errorFields(error) });
      }
    },
  );

  // The sweeper: a schedule (run by one worker at a time) sends a job, and any worker handles it.
  await boss.createQueue(SWEEP_QUEUE);
  await boss.schedule(SWEEP_QUEUE, SWEEP_CRON);
  await boss.work(SWEEP_QUEUE, { batchSize: 1 }, async () => {
    await sweepStuckIngests(deps);
  });

  await boss.work("purge-files", { batchSize: 1 }, async ([job]) => {
    if (!job) return;
    const parsed = PurgeData.safeParse(job.data);
    if (!parsed.success) return;
    const { deleted, refused } = await purgeFiles(opts.deps.store, parsed.data);
    if (refused > 0) log("purge_refused", { jobId: job.id, refused }); // never retried: the keys would be refused again
    log("purge_finished", { jobId: job.id, files: deleted });
  });

  return { boss, enqueue, stop: () => boss.stop({ graceful: true, timeout: 25_000 }) };
}
