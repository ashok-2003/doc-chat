import { ApiError } from "./api";

/** The toast text for a failed call: the plain message, plus "Try again in N s." when the server said how long. */
export function retryMessage(err: unknown): string {
  if (!(err instanceof ApiError)) return "Something went wrong. Please try again.";
  return err.retryAfterSeconds ? `${err.message} Try again in ${err.retryAfterSeconds} s.` : err.message;
}
