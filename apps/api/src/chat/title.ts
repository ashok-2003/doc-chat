// A conversation's title: its first question, cut for the list (spec §6).
const MAX = 60;
const WORD_WINDOW = 15;

/** The question on one line, cut at 60 characters on a word boundary when one falls in the last 15 characters. */
export function conversationTitle(question: string): string {
  const text = question.replace(/\s+/g, " ").trim();
  if (text.length <= MAX) return text;
  const head = text.slice(0, MAX);
  // The cut is clean when the next character is a space; otherwise back up to the last space in the window.
  if (text[MAX] === " ") return head;
  const space = head.lastIndexOf(" ");
  return space >= MAX - WORD_WINDOW ? head.slice(0, space) : head;
}
