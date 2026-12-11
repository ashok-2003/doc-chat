import type { Block } from "../chunk/blocks.js";
import { markdownToBlocks } from "../chunk/markdown-to-blocks.js";

/** TXT: paragraphs split on blank lines, never headings. MD: the Markdown block parser. Neither has pages. */
export function textToBlocks(text: string, kind: "txt" | "md"): Block[] {
  const clean = text.replace(/^\uFEFF/u, "").replace(/\r\n?/gu, "\n");
  if (kind === "md") return markdownToBlocks(clean, null);
  return clean
    .split(/\n[ \t]*\n/u)
    .map((p) => p.trim())
    .filter((p) => p !== "")
    .map((p) => ({ type: "paragraph", text: p, page: null }));
}
