// The source panel: the chunk a citation points at (version + content hash; the first one by ordinal in that version).
// A version replaced since loses its chunks, so its citations answer 404 and the web shows the stored quote instead.
import { getSourceChunk, withUser } from "@doc-chat/db";
import { SourceDtoSchema, type SourceDto } from "@doc-chat/shared";
import { Router, type RequestHandler } from "express";
import { z } from "zod";
import type { AppDeps } from "../deps.js";
import { HttpError } from "../errors.js";

/** Long enough to open the PDF page, short enough that a copied link soon stops working. */
const FILE_URL_SECONDS = 300;
const Params = z.object({ versionId: z.uuid(), contentHash: z.string().min(1).max(128) });

export function sourceRouter(deps: AppDeps, requireUser: RequestHandler): Router {
  const router = Router();

  router.get("/:versionId/:contentHash", requireUser, async (req, res) => {
    const params = Params.safeParse(req.params);
    if (!params.success) throw new HttpError(404, "not_found");
    const { versionId, contentHash } = params.data;
    const chunk = await withUser(deps.pool, req.userId, (tx) => getSourceChunk(tx, versionId, contentHash));
    if (!chunk) throw new HttpError(404, "not_found");

    // Only an active version still has its file: a replaced version's file is purged.
    const fileUrl =
      chunk.isActive && chunk.mime === "application/pdf"
        ? await deps.store.signedUrl(chunk.fileKey, FILE_URL_SECONDS)
        : null;
    const source: SourceDto = {
      text: chunk.text,
      prefix: chunk.prefix,
      pageStart: chunk.pageStart,
      pageEnd: chunk.pageEnd,
      headingPath: chunk.headingPath,
      flagged: chunk.flagged,
      mime: chunk.mime,
      fileUrl,
    };
    res.json(SourceDtoSchema.parse(source));
  });

  return router;
}
