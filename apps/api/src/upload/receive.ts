// The upload body, streamed: busboy enforces the byte cap while the file is written to a temp file and hashed in one
// pass. Nothing is held in memory beyond a small head used to sniff the type.
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { LIMITS } from "@doc-chat/shared";
import busboy from "busboy";
import type { Request } from "express";
import { HttpError } from "../errors.js";

const HEAD_BYTES = 4096;
const MAX_NAME_CHARS = 120;
const MAX_EXT_CHARS = 20;
const FIELD = "file";
// The deadline for the whole body grows with the declared size, from 60 s to 180 s for the 25 MB cap (a link of about
// 1.1 Mbit/s still finishes). It is a deadline for the whole body, not an idle timer, so a client that drips bytes is
// cut when it passes, and it never exceeds 180 s. The servers' requestTimeout (LIMITS.http) is longer than this.
const RECEIVE_MIN_MS = LIMITS.upload.receiveMinMs;
const RECEIVE_MAX_MS = LIMITS.upload.receiveMaxMs;

export function receiveDeadlineMs(declaredBytes: number | undefined): number {
  if (declaredBytes === undefined || !Number.isFinite(declaredBytes) || declaredBytes < 0) return RECEIVE_MAX_MS;
  const share = Math.min(1, declaredBytes / LIMITS.file.maxBytes);
  return Math.round(RECEIVE_MIN_MS + share * (RECEIVE_MAX_MS - RECEIVE_MIN_MS));
}

export type ReceivedFile = {
  path: string;
  bytes: number;
  sha256: string;
  /** The first bytes, for the type sniff. */
  head: Buffer;
  /** The name as sent; clean it with `cleanName`. */
  rawName: string;
};

// Control characters (newlines included), invisible format characters (bidi marks, zero-width) and line/paragraph separators.
const UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/**
 * A name that is safe to store, show and put in an AI prompt: path parts, control characters (newlines included) and
 * direction marks removed, trimmed, at most 120 characters (the extension kept). `title` is the name without its
 * extension. Empty after cleaning gives "Untitled".
 */
export function cleanName(raw: string): { fileName: string; title: string } {
  const base = raw.split(/[\\/]/u).at(-1) ?? "";
  const name = base.replace(UNSAFE, "").trim();
  const dot = name.lastIndexOf(".");
  const hasExt = dot >= 0 && name.length - dot <= MAX_EXT_CHARS;
  const ext = hasExt ? name.slice(dot) : "";
  let stem = (hasExt ? name.slice(0, dot) : name).trim();
  if (/^\.*$/u.test(stem)) stem = ""; // empty or only dots ("..", ".") is no name
  const clip = (s: string, n: number): string => Array.from(s).slice(0, n).join("").trim();
  const shortStem = clip(stem, MAX_NAME_CHARS - Array.from(ext).length);
  return {
    fileName: `${shortStem === "" ? "Untitled" : shortStem}${ext === "." ? "" : ext}`,
    title: shortStem === "" ? "Untitled" : shortStem,
  };
}

/** Streams the one multipart "file" part into `dir`. Throws HttpError: 413 too large, 400 malformed, 422 empty is the caller's. */
export function receiveFile(
  req: Request,
  dir: string,
  timeoutMs = receiveDeadlineMs(req.headers["content-length"] ? Number(req.headers["content-length"]) : undefined),
): Promise<ReceivedFile> {
  return new Promise((resolve, reject) => {
    let parser: busboy.Busboy;
    try {
      parser = busboy({
        headers: req.headers,
        defParamCharset: "utf8",
        limits: { files: 1, fileSize: LIMITS.file.maxBytes, fields: 4, fieldSize: 1024, parts: 6, headerPairs: 20 },
      });
    } catch {
      reject(new HttpError(400, "invalid_request")); // not multipart
      return;
    }

    let settled = false;
    let stored: Promise<ReceivedFile> | undefined;
    let out: ReturnType<typeof createWriteStream> | undefined;
    const timer = setTimeout(() => fail(new HttpError(408, "upload_timeout")), timeoutMs);
    const fail = (error: HttpError): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.unpipe(parser);
      out?.destroy();
      reject(error);
    };

    parser.on("file", (name, stream, info) => {
      if (name !== FIELD || stored) {
        if (name === FIELD) fail(new HttpError(400, "invalid_request")); // a second file
        stream.resume();
        return;
      }
      const path = join(dir, "upload");
      const hash = createHash("sha256");
      const head: Buffer[] = [];
      let headLength = 0;
      let bytes = 0;
      const tap = new Transform({
        transform(chunk: Buffer, _enc, done) {
          hash.update(chunk);
          bytes += chunk.length;
          if (headLength < HEAD_BYTES) {
            head.push(chunk.subarray(0, HEAD_BYTES - headLength));
            headLength += head.at(-1)!.length;
          }
          done(null, chunk);
        },
      });
      out = createWriteStream(path, { flags: "wx" });
      stream.on("limit", () => fail(new HttpError(413, "file_too_large")));
      stored = pipeline(stream, tap, out).then(() => ({
        path,
        bytes,
        sha256: hash.digest("hex"),
        head: Buffer.concat(head),
        rawName: info.filename ?? "",
      }));
      const pending = stored;
      pending.catch(() => {}); // the outcome is read below; a failed pipeline is reported once
    });
    parser.on("filesLimit", () => fail(new HttpError(400, "invalid_request")));
    parser.on("partsLimit", () => fail(new HttpError(400, "invalid_request")));
    parser.on("fieldsLimit", () => fail(new HttpError(400, "invalid_request")));
    parser.on("error", () => fail(new HttpError(400, "invalid_request")));
    parser.on("close", () => {
      if (settled) return;
      if (!stored) return fail(new HttpError(400, "invalid_request"));
      stored.then(
        (file) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(file);
        },
        () => fail(new HttpError(400, "invalid_request")),
      );
    });
    // The client went away before the body was complete.
    req.on("close", () => {
      if (!req.complete) fail(new HttpError(400, "invalid_request"));
    });
    req.on("error", () => fail(new HttpError(400, "invalid_request")));
    req.pipe(parser);
  });
}
