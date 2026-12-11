// One answer as server-sent events over a POST response (EventSource cannot POST, so the web reads it with fetch).
import type { SseEvent } from "@doc-chat/shared";
import type { Response } from "express";

/** Keeps proxies from closing a quiet stream while the model thinks. */
export const PING_INTERVAL_MS = 15_000;

export type SseStream = {
  /** Writes `data: <JSON>` and a blank line; dropped once the stream is closed. */
  send(event: SseEvent): void;
  /** Ends the response (if the client is still there) and stops the pings. */
  end(): void;
};

/**
 * Opens `res` as an event stream: headers sent at once, unbuffered and untransformed by proxies, and a `: ping` comment
 * every PING_INTERVAL_MS. When the client goes away before end(), `onClientGone` runs and nothing more is written.
 *
 * The response's "close" is the disconnect signal: the request's "close" fires as soon as its body has been read.
 */
export function openSse(res: Response, onClientGone: () => void): SseStream {
  if (res.destroyed) {
    // The client left before the stream opened (while the question was being saved): its "close" has already fired.
    onClientGone();
    return { send: () => {}, end: () => {} };
  }
  res.status(200).set({
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders();

  let open = true;
  const write = (text: string) => {
    if (open && !res.writableEnded && !res.destroyed) res.write(text);
  };
  const ping = setInterval(() => write(": ping\n\n"), PING_INTERVAL_MS);
  res.on("close", () => {
    clearInterval(ping);
    const gone = open && !res.writableEnded;
    open = false;
    if (gone) onClientGone();
  });

  return {
    send: (event) => write(`data: ${JSON.stringify(event)}\n\n`),
    end: () => {
      clearInterval(ping);
      if (open && !res.writableEnded && !res.destroyed) res.end();
      open = false;
    },
  };
}
