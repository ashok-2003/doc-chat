import { LIMITS } from "@doc-chat/shared";
import type { Redis } from "ioredis";
import type { Request, RequestHandler, Response } from "express";
import type { Logger } from "pino";
import { clientIp, limitKeyOf } from "../client-ip.js";
import { HttpError } from "../errors.js";
import { acquireSlot } from "./concurrency.js";
import { HOUR, MINUTE, slidingWindow } from "./sliding-window.js";
import { tokenBucket } from "./token-bucket.js";

/** A check throws HttpError(429) to refuse; it returns to allow. */
type Check<A extends unknown[] = [Request]> = (...args: A) => Promise<void>;

const refuse = (what: string, retryAfter: number): HttpError =>
  new HttpError(429, "rate_limited", retryAfter, `Too many ${what}. Try again in ${retryAfter} s.`);

export const uploadsKey = (userId: string): string => `rl:upload:${userId}`;

/** Runs the handlers one after another; the first to fail ends the chain. */
export function chain(...handlers: RequestHandler[]): RequestHandler {
  return (req, res, next) => {
    let i = 0;
    const step = (err?: unknown): void => {
      if (err !== undefined) return next(err as Error);
      const h = handlers[i++];
      if (!h) return next();
      try {
        const r = h(req, res, step) as unknown;
        if (r instanceof Promise) r.catch(step);
      } catch (e) {
        step(e);
      }
    };
    step();
  };
}

export const onlyWhen =
  (when: (req: Request) => boolean, handler: RequestHandler): RequestHandler =>
  (req, res, next) =>
    when(req) ? handler(req, res, next) : next();

export function createLimits(
  redis: Redis,
  log: Logger,
  config: { CLIENT_IP_HEADER?: string },
  opts: { acquire?: typeof acquireSlot } = {},
) {
  const acquire = opts.acquire ?? acquireSlot;
  // If Redis is down every check fails OPEN (the error code is logged): the windows only shield capacity, and the
  // spend guard still caps the money, so an outage must not take the whole demo down with it.
  const failOpen =
    <A extends unknown[]>(name: string, check: Check<A>): Check<A> =>
    async (...args) => {
      try {
        await check(...args);
      } catch (error) {
        if (error instanceof HttpError) throw error;
        const e = error as { name?: unknown; code?: unknown } | null;
        log.error(
          {
            limit: name,
            errName: typeof e?.name === "string" ? e.name : "unknown",
            errCode: typeof e?.code === "string" ? e.code : undefined,
          },
          "rate limit check failed; allowing the request",
        );
      }
    };
  const toMiddleware =
    (check: Check<[Request, Response]>): RequestHandler =>
    (req, res, next) => {
      check(req, res).then(() => next(), next);
    };

  const window =
    (key: (req: Request) => string, max: number, windowSec: number, what: string): Check =>
    async (req) => {
      const r = await slidingWindow(redis, key(req), max, windowSec);
      if (!r.ok) throw refuse(what, r.retryAfter);
    };

  const perIp = failOpen(
    "ip",
    window((req) => `rl:ip:${limitKeyOf(clientIp(req, config))}`, LIMITS.ip.requestsPerMinute, MINUTE, "requests"),
  );
  const newUser = failOpen(
    "newUser",
    window(
      (req) => `rl:newuser:${limitKeyOf(clientIp(req, config))}`,
      LIMITS.ip.newUsersPerHour,
      HOUR,
      "new visitors from this network",
    ),
  );
  const perUser = failOpen(
    "user",
    window((req) => `rl:user:${req.userId}`, LIMITS.user.apiCallsPerMinute, MINUTE, "requests"),
  );
  const upload = failOpen(
    "upload",
    window((req) => uploadsKey(req.userId), LIMITS.user.uploadsPerHour, HOUR, "uploads"),
  );

  // One answer at a time per user, then the 5-burst bucket. The slot goes first so a refused second answer costs no
  // token; it is released on the RESPONSE's "close"/"finish" (the request's "close" fires before a handler attaches).
  const ask = failOpen("ask", async (req: Request, res: Response) => {
    const release = await acquire(
      redis,
      `slot:ask:${req.userId}`,
      LIMITS.user.maxStreams,
      LIMITS.chat.streamTtlSeconds,
    );
    if (!release) throw refuse("answers at once", LIMITS.chat.streamRetrySeconds);
    const free = () => {
      release().catch(() => {}); // a slot that cannot be released expires on its own
    };
    res.once("close", free);
    res.once("finish", free);
    // The client may have left while the slot was being taken: its "close" has already fired and will not again.
    if (res.destroyed || res.writableEnded) {
      free();
      return;
    }
    try {
      const r = await tokenBucket(redis, `rl:ask:${req.userId}`, LIMITS.chat.burst, LIMITS.chat.refillSeconds);
      if (!r.ok) throw refuse("questions", r.retryAfter);
    } catch (error) {
      free();
      throw error;
    }
  });

  return {
    perIp: toMiddleware(perIp),
    perUser: toMiddleware(perUser),
    upload: toMiddleware(upload),
    ask: toMiddleware(ask),
    /** For requireUser's `beforeCreate`: runs only when a new user is about to be minted. */
    newUser,
  };
}
