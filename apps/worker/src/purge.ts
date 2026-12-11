/** Deletes the files of versions that were replaced, failed or deleted. Keys that are already gone are ignored by the store. */
export async function purgeFiles(
  store: { delete(keys: string[]): Promise<void> },
  job: { keys: string[] },
): Promise<void> {
  if (job.keys.length > 0) await store.delete(job.keys);
}
