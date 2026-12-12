/**
 * Deletes the files of versions that were replaced, failed or deleted. Keys that are already gone are ignored by the store.
 * Defence in depth: the job's data is trusted only as far as the user's own folder. Every file the API stores lives under
 * `users/{userId}/`, so any other key (another user's, a bare one, one that climbs out with `..`) is refused, not deleted.
 */
export async function purgeFiles(
  store: { delete(keys: string[]): Promise<void> },
  job: { userId: string; keys: string[] },
): Promise<{ deleted: number; refused: number }> {
  const prefix = `users/${job.userId}/`;
  const own = job.keys.filter(
    (key) =>
      key.length > prefix.length &&
      key.startsWith(prefix) &&
      !key.split("/").some((part) => part === ".." || part === "."),
  );
  if (own.length > 0) await store.delete(own);
  return { deleted: own.length, refused: job.keys.length - own.length };
}
