import type { RequestHandler } from "express";
import { HttpError } from "./errors.js";

const WRITES = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** Blocks cross-site writes: a browser sends Origin on them. A missing header (same-origin fetch, server tools) passes. */
export function originCheck(appOrigin: string): RequestHandler {
  return (req, _res, next) => {
    const origin = req.get("origin");
    next(
      WRITES.has(req.method) && origin !== undefined && origin !== appOrigin
        ? new HttpError(403, "forbidden_origin")
        : undefined,
    );
  };
}
