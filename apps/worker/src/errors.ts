// Errors the ingest acts on. Messages are plain sentences shown to the user (versions.error) and never carry document text.

/** The file cannot be processed and retrying will not help: the version is marked failed with this message. */
export class ValidationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ValidationError";
  }
}

/** The version was deleted while the job ran: stop, nothing is left to clean up. Thrown inside a transaction, it rolls back. */
export class GoneError extends Error {
  constructor() {
    super("The version no longer exists.");
    this.name = "GoneError";
  }
}

/** The message every version gets when its last retry fails for a reason the user cannot act on. */
export const GENERIC_FAILURE = "We couldn't process this file.";

/** Postgres error code, also when drizzle wrapped the driver's error. Never read `message`: it can carry SQL parameters. */
export function pgCode(error: unknown): string | undefined {
  const e = error as { code?: unknown; cause?: { code?: unknown } } | null;
  const code = e?.code ?? e?.cause?.code;
  return typeof code === "string" ? code : undefined;
}
