import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createUpload,
  decideNewVersion,
  deleteDocument,
  DuplicateError,
  listDocuments,
  listVersions,
  NotFoundError,
  NotNeedingDecisionError,
  QuotaError,
  usageCounts,
  VersionInProgressError,
  withUser,
} from "@doc-chat/db";
import { checkDocxZip, sniffKind } from "@doc-chat/rag";
import { z } from "zod";
import { LIMITS, type DocumentDto, type FileKind } from "@doc-chat/shared";
import { Router, type Request, type RequestHandler } from "express";
import type { Logger } from "pino";
import type { AppDeps } from "../deps.js";
import { HttpError } from "../errors.js";
import { defaultLimiter } from "../upload/limiter.js";
import { inspectPdfFile } from "../upload/inspect-worker.js";
import { cleanName, receiveFile } from "../upload/receive.js";

const MIME: Record<FileKind, string> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  txt: "text/plain",
  md: "text/markdown",
};

const PROCESSING_RETRY_AFTER_SECONDS = 30;
const Id = z.uuid();
const DecisionBody = z.object({ action: z.enum(["replace", "separate"]) }).strict();

/** Maps what the database layer throws to what the visitor sees; anything else stays a 500. */
function toHttpError(error: unknown): unknown {
  // A full processing slot is a rate limit that frees itself: ingest of a document takes seconds to a few minutes, so
  // 30 s is a fair time to ask again without hammering. The other quotas stay 422: waiting does not clear them.
  if (error instanceof QuotaError) {
    return error.code === "too_many_processing"
      ? new HttpError(429, error.code, PROCESSING_RETRY_AFTER_SECONDS)
      : new HttpError(422, error.code);
  }
  if (error instanceof DuplicateError) {
    return new HttpError(409, "duplicate_file", undefined, `Already uploaded as ${error.title} v${error.versionNo}.`);
  }
  if (error instanceof VersionInProgressError) return new HttpError(409, "version_in_progress");
  if (error instanceof NotFoundError) return new HttpError(404, "not_found");
  if (error instanceof NotNeedingDecisionError) return new HttpError(409, "invalid_request", undefined, error.message);
  return error;
}

/**
 * Every check runs on the streamed temp file before anything is stored or queued; the temp directory is removed on
 * every path. Routes carry `requireUser` themselves so an unknown subpath never creates a user (see app.ts).
 */
export function documentsRouter(deps: AppDeps, requireUser: RequestHandler, log: Logger): Router {
  const { pool, store, enqueue } = deps;
  const limiter = deps.upload?.limiter ?? defaultLimiter();

  async function upload(req: Request, documentId?: string): Promise<DocumentDto> {
    const userId = req.userId;
    const dir = await mkdtemp(join(deps.upload?.tmpRoot ?? tmpdir(), "doc-chat-upload-"));
    try {
      const file = await receiveFile(req, dir, deps.upload?.receiveTimeoutMs);
      if (file.bytes === 0) throw new HttpError(422, "corrupt_file");
      const { fileName, title } = cleanName(file.rawName);
      const kind = sniffKind(file.head, fileName);
      if (!kind) throw new HttpError(415, "unsupported_type");

      let pages: number | null = null;
      if (kind === "pdf") {
        const release = await limiter.acquire();
        const started = Date.now();
        const verdict = await inspectPdfFile(file.path).finally(release);
        // Ids and timing only: an "ms" near INSPECT_TIMEOUT_MS means the deadline, not the file, refused it.
        if (verdict.kind !== "ok") log.warn({ userId, verdict: verdict.kind, ms: Date.now() - started }, "pdf_refused");
        if (verdict.kind === "encrypted") throw new HttpError(422, "encrypted_pdf");
        if (verdict.kind === "corrupt") throw new HttpError(422, "corrupt_file");
        if (verdict.pages > LIMITS.file.maxPages) throw new HttpError(422, "too_many_pages");
        pages = verdict.pages;
      } else if (kind === "docx") {
        // Central directory only; the zip is never inflated here.
        const release = await limiter.acquire();
        const zip = await readFile(file.path).then(checkDocxZip).finally(release);
        if (zip !== "ok") throw new HttpError(422, "corrupt_file");
      }

      const fileKey = `users/${userId}/files/${randomUUID()}`;
      await store.put(fileKey, createReadStream(file.path), MIME[kind]);
      try {
        const document = await withUser(pool, userId, async (tx) => {
          const made = await createUpload(tx, enqueue, {
            ...(documentId && { documentId }),
            title,
            fileName,
            fileKey,
            sha256: file.sha256,
            mime: MIME[kind],
            bytes: file.bytes,
            pages,
          });
          const found = (await listDocuments(tx)).find((d) => d.id === made.documentId);
          if (!found) throw new NotFoundError();
          return found;
        });
        log.info({ userId, documentId: document.id, bytes: file.bytes, kind }, "upload stored");
        return document;
      } catch (error) {
        // Nothing may be left behind: the object was stored before the row (best effort; logged by code only).
        await store.delete([fileKey]).catch((e: unknown) => {
          const code = (e as { code?: unknown } | null)?.code;
          log.error({ errCode: typeof code === "string" ? code : undefined }, "could not remove stored object");
        });
        throw toHttpError(error);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /** A rejected body may still be arriving: have the server close the connection after the answer. */
  const closeOnError = (res: { set(name: string, value: string): unknown }, error: unknown): unknown => {
    if (error instanceof HttpError) res.set("Connection", "close");
    return error;
  };

  const router = Router();

  router.get("/", requireUser, async (req, res) => {
    const { documents, usage } = await withUser(pool, req.userId, async (tx) => ({
      documents: await listDocuments(tx),
      usage: await usageCounts(tx),
    }));
    res.json({ documents, usage: { documents: usage.documents, bytes: usage.bytes } });
  });

  router.post("/", requireUser, async (req, res) => {
    const document = await upload(req).catch((e: unknown) => {
      throw closeOnError(res, e);
    });
    res.status(201).json({ document });
  });

  router.post("/:id/versions", requireUser, async (req, res) => {
    const id = Id.safeParse(req.params.id);
    if (!id.success) throw new HttpError(404, "not_found");
    const document = await upload(req, id.data).catch((e: unknown) => {
      throw closeOnError(res, e);
    });
    res.status(201).json({ document });
  });

  router.get("/:id/versions", requireUser, async (req, res) => {
    const id = Id.safeParse(req.params.id);
    if (!id.success) throw new HttpError(404, "not_found");
    const versions = await withUser(pool, req.userId, (tx) => listVersions(tx, id.data));
    if (!versions) throw new HttpError(404, "not_found");
    res.json(versions);
  });

  router.delete("/:id", requireUser, async (req, res) => {
    const id = Id.safeParse(req.params.id);
    if (!id.success) throw new HttpError(404, "not_found");
    const removed = await withUser(pool, req.userId, (tx) => deleteDocument(tx, enqueue, id.data));
    if (!removed) throw new HttpError(404, "not_found");
    log.info({ userId: req.userId, documentId: id.data }, "document deleted");
    res.status(204).end();
  });

  return router;
}

/** The answer to "this looks like a new version": POST /:id/decision { action }. Mounted at /api/versions. */
export function versionsRouter(deps: AppDeps, requireUser: RequestHandler, log: Logger): Router {
  const { pool, enqueue } = deps;
  const router = Router();
  router.post("/:id/decision", requireUser, async (req, res) => {
    const id = Id.safeParse(req.params.id);
    if (!id.success) throw new HttpError(404, "not_found");
    const body = DecisionBody.parse(req.body);
    await withUser(pool, req.userId, (tx) => decideNewVersion(tx, enqueue, id.data, body.action)).catch(
      (e: unknown) => {
        throw toHttpError(e);
      },
    );
    log.info({ userId: req.userId, versionId: id.data, action: body.action }, "version decision");
    res.status(204).end();
  });
  return router;
}
