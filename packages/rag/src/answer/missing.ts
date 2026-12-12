import { extractNumbers } from "../text/index.js";

export const MISSING_FALLBACK = "Some parts of your question aren't covered by your documents.";
const MAX_MISSING_CHARS = 150;

const URL_LIKE =
  /(?:https?:\/\/|www\.)\S+|\b[\w-]+(?:\.[\w-]+)*\.(?:com|org|net|io|in|co|ai|app|dev|me|info|biz|xyz|gov|edu|uk|de|ly|link|site|online)\b/i;
const EMAIL_LIKE = /\S+@\S+\.\S+/;

/**
 * The one place model-written "what is missing" text is cleaned before it is shown. It is not checked against the
 * sources, so it is capped, and replaced by a fixed sentence when it carries a link, an email address or a number the
 * question did not contain (the shapes a planted instruction would use to smuggle a fact or a lure to the user).
 */
export function sanitizeMissing(missing: string | null | undefined, question: string): string | null {
  const text = (missing ?? "").trim();
  if (text === "") return null;
  if (URL_LIKE.test(text) || EMAIL_LIKE.test(text)) return MISSING_FALLBACK;
  const known = new Set(extractNumbers(question));
  if (!extractNumbers(text).every((n) => known.has(n))) return MISSING_FALLBACK;
  return text.length > MAX_MISSING_CHARS ? text.slice(0, MAX_MISSING_CHARS).trimEnd() : text;
}
