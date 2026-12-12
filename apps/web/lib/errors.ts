import { ApiError } from "./api";

/** The toast text for a failed call: the plain message, plus "Try again in N s." when the server said how long. */
export function retryMessage(err: unknown): string {
  if (!(err instanceof ApiError)) return "Something went wrong. Please try again.";
  // The server's own 429 message already says "Try again in N s."; do not say it twice.
  if (!err.retryAfterSeconds || /try again in/i.test(err.message)) return err.message;
  return `${err.message} Try again in ${err.retryAfterSeconds} s.`;
}

/** What an initial load that failed should say: the server's rate-limit message (with the wait) on a 429, else `generic`. */
export function loadFailureMessage(err: unknown, generic: string): string {
  return err instanceof ApiError && err.code === "rate_limited" ? retryMessage(err) : generic;
}
