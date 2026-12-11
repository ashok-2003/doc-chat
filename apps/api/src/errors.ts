import { ERROR_MESSAGES, type ErrorCode } from "@doc-chat/shared";
import type { ErrorRequestHandler } from "express";
import type { Logger } from "pino";
import { ZodError } from "zod";

/** An error the client should see: its code picks the plain-language message from packages/shared. */
export class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: ErrorCode,
    public readonly retryAfterSeconds?: number,
    /** Only for a message that must carry a value (the duplicate's title); it must never hold file text beyond that. */
    message: string = ERROR_MESSAGES[code],
  ) {
    super(message);
    this.name = "HttpError";
  }
}

/** Never put `err.message` or a stack in the log: database errors carry SQL parameters, i.e. user text. */
export function errorHandler(log: Logger): ErrorRequestHandler {
  return (err, req, res, next) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    if (err instanceof HttpError) {
      if (err.retryAfterSeconds !== undefined) res.set("Retry-After", String(Math.ceil(err.retryAfterSeconds)));
      res.status(err.status).json({
        code: err.code,
        message: err.message,
        ...(err.retryAfterSeconds !== undefined && { retryAfterSeconds: err.retryAfterSeconds }),
      });
      return;
    }
    if (err instanceof ZodError || (err as { type?: string } | null)?.type === "entity.parse.failed") {
      res.status(400).json({ code: "invalid_request", message: ERROR_MESSAGES.invalid_request });
      return;
    }
    const status = (err as { status?: number } | null)?.status;
    if (status === 413) {
      res.status(413).json({ code: "invalid_request", message: ERROR_MESSAGES.invalid_request });
      return;
    }
    const e = err as { name?: unknown; code?: unknown } | null;
    log.error(
      {
        errName: typeof e?.name === "string" ? e.name : "unknown",
        errCode: typeof e?.code === "string" ? e.code : undefined,
        route: `${req.method} ${req.path}`,
      },
      "request failed",
    );
    res.status(500).json({ code: "internal", message: ERROR_MESSAGES.internal });
  };
}
