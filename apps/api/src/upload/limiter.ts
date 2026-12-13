import { positiveIntFromEnv } from "@doc-chat/shared";
import { HttpError } from "../errors.js";

export type Limiter = { acquire(): Promise<() => void> };

const RETRY_AFTER_SECONDS = 60;

/**
 * A counting semaphore for the heavy per-upload work (PDF inspection in a worker, reading a DOCX into memory). A request
 * that would wait longer than `maxWaitMs` gets 503 `busy` with Retry-After. `acquire` resolves to a release function.
 */
export function createLimiter(o: { max: number; maxWaitMs: number }): Limiter {
  let active = 0;
  const waiting: Array<() => void> = [];
  const release = (): void => {
    const next = waiting.shift();
    if (next)
      next(); // the slot passes straight to the next waiter
    else active--;
  };
  return {
    acquire() {
      if (active < o.max) {
        active++;
        return Promise.resolve(once(release));
      }
      return new Promise((resolve, reject) => {
        const grant = (): void => {
          clearTimeout(timer);
          resolve(once(release));
        };
        const timer = setTimeout(() => {
          waiting.splice(waiting.indexOf(grant), 1);
          reject(new HttpError(503, "busy", RETRY_AFTER_SECONDS));
        }, o.maxWaitMs);
        waiting.push(grant);
      });
    },
  };
}

const once = (fn: () => void): (() => void) => {
  let done = false;
  return () => {
    if (!done) {
      done = true;
      fn();
    }
  };
};

/** At most INSPECT_CONCURRENCY (default 3) inspections at once; wait at most INSPECT_WAIT_MS (default 15 s). */
export const defaultLimiter = (env: NodeJS.ProcessEnv = process.env): Limiter =>
  createLimiter({
    max: positiveIntFromEnv(env.INSPECT_CONCURRENCY, 3),
    maxWaitMs: positiveIntFromEnv(env.INSPECT_WAIT_MS, 15_000),
  });
