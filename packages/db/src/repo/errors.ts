// Errors the document repo throws for the API and worker to act on. Messages come from ERROR_MESSAGES (or are fixed
// text) and never carry the user's text; DuplicateError carries the matching document's title as a field.
import { ERROR_MESSAGES, type ErrorCode } from "@doc-chat/shared";

export type QuotaCode = Extract<ErrorCode, "quota_documents" | "quota_storage" | "too_many_processing">;

/** An upload would pass one of the user's limits (LIMITS.user). */
export class QuotaError extends Error {
  readonly code: QuotaCode;

  constructor(code: QuotaCode) {
    super(ERROR_MESSAGES[code]);
    this.name = "QuotaError";
    this.code = code;
  }
}

/** The same file (by SHA-256) is already one of the user's live versions: `title` is its document, `versionNo` it. */
export class DuplicateError extends Error {
  readonly code = "duplicate_file" satisfies ErrorCode;
  readonly title: string;
  readonly versionNo: number;

  constructor(existing: { title: string; versionNo: number }) {
    super(ERROR_MESSAGES.duplicate_file);
    this.name = "DuplicateError";
    this.title = existing.title;
    this.versionNo = existing.versionNo;
  }
}

/** A new version of a document that still has a version being processed. */
export class VersionInProgressError extends Error {
  readonly code = "version_in_progress" satisfies ErrorCode;

  constructor() {
    super(ERROR_MESSAGES.version_in_progress);
    this.name = "VersionInProgressError";
  }
}

/** The document or version does not exist for this user (or, for activateVersion, was already replaced). */
export class NotFoundError extends Error {
  readonly code = "not_found" satisfies ErrorCode;

  constructor() {
    super(ERROR_MESSAGES.not_found);
    this.name = "NotFoundError";
  }
}

/**
 * activateVersion was asked to activate a version that can no longer become active: it was replaced (superseded),
 * failed (its file is purged), or is older than the document's active version. A stale or duplicate job: nothing changed.
 */
export class StaleVersionError extends Error {
  constructor() {
    super("This version can no longer become the active version.");
    this.name = "StaleVersionError";
  }
}

/**
 * writeVersionChunks found a chunk whose content is not in chunk_contents: never written, or garbage-collected after
 * the ingest found it cached. Nothing was kept; running the ingest again embeds the missing chunk.
 */
export class MissingChunkContentError extends Error {
  constructor() {
    super("Some chunks of this version point at content that is not stored; run the ingest again.");
    this.name = "MissingChunkContentError";
  }
}
