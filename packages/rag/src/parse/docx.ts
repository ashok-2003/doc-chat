import { LIMITS } from "@doc-chat/shared";
import mammoth from "mammoth";
import { NodeType, parse, type HTMLElement, type Node } from "node-html-parser";
import sanitizeHtml from "sanitize-html";
import { fromBufferPromise } from "yauzl";
import type { Block } from "../chunk/blocks.js";
import { CorruptFileError } from "./errors.js";

const toBuffer = (bytes: Uint8Array): Buffer => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** Zip-bomb guard from the central directory alone: nothing is inflated. */
export async function checkDocxZip(bytes: Uint8Array): Promise<"ok" | "zip_bomb" | "corrupt"> {
  const { maxEntries, maxRatio, maxUncompressedBytes } = LIMITS.docx;
  try {
    const zip = await fromBufferPromise(toBuffer(bytes), { lazyEntries: true });
    if (zip.entryCount > maxEntries) {
      zip.close();
      return "zip_bomb";
    }
    let total = 0;
    let hasDocument = false;
    for await (const entry of zip.eachEntry()) {
      const { compressedSize: packed, uncompressedSize: size } = entry;
      total += size;
      const ratio = packed > 0 ? size / packed : size > 0 ? Infinity : 0;
      if (total > maxUncompressedBytes || ratio > maxRatio) return "zip_bomb"; // leaving the loop closes the zip
      if (entry.fileName === "word/document.xml") hasDocument = true;
    }
    return hasDocument ? "ok" : "corrupt";
  } catch {
    return "corrupt";
  }
}

/** DOCX to blocks (no pages): mammoth HTML, sanitized to structure-only tags, then walked. */
export async function docxToBlocks(bytes: Uint8Array): Promise<Block[]> {
  const verdict = await checkDocxZip(bytes);
  if (verdict !== "ok") throw new CorruptFileError(`The DOCX failed the zip check (${verdict}).`);
  let html: string;
  try {
    const result = await mammoth.convertToHtml(
      { buffer: toBuffer(bytes) },
      {
        externalFileAccess: false, // never follow a linked file or URL from an untrusted document
        convertImage: mammoth.images.imgElement(() => Promise.resolve({ src: "" })), // skip decoding images
      },
    );
    html = result.value;
  } catch (cause) {
    throw new CorruptFileError("The DOCX could not be read.", { cause });
  }
  return docxHtmlToBlocks(html);
}

const ALLOWED_TAGS = [
  ...["h1", "h2", "h3", "h4", "h5", "h6", "p", "ul", "ol", "li", "br", "strong", "em"],
  ...["table", "thead", "tbody", "tfoot", "tr", "th", "td"],
];
const HEADING = /^h([1-6])$/u;

const clean = (s: string): string => s.replace(/\s+/gu, " ").trim();
const tag = (n: Node): string =>
  n.nodeType === NodeType.ELEMENT_NODE ? (n as HTMLElement).rawTagName.toLowerCase() : "";
const children = (n: Node, ...tags: string[]): HTMLElement[] =>
  n.childNodes.filter((c): c is HTMLElement => tags.includes(tag(c)));

function listItems(list: HTMLElement, out: Block[]): void {
  for (const li of children(list, "li")) {
    const own = clean(
      li.childNodes
        .filter((c) => !["ul", "ol"].includes(tag(c)))
        .map((c) => c.text)
        .join(" "),
    );
    if (own) out.push({ type: "paragraph", text: `- ${own}`, page: null });
    for (const nested of children(li, "ul", "ol")) listItems(nested, out);
  }
}

function tableBlock(table: HTMLElement): Block | null {
  const rowsEls = [
    ...children(table, "tr"),
    ...children(table, "thead", "tbody", "tfoot").flatMap((s) => children(s, "tr")),
  ];
  let header: string[] | null = null;
  const rows: string[][] = [];
  for (const tr of rowsEls) {
    const cells = children(tr, "th", "td");
    if (cells.length === 0) continue;
    const texts = cells.map((c) => clean(c.text));
    if (header === null && rows.length === 0 && cells.every((c) => tag(c) === "th")) header = texts;
    else rows.push(texts);
  }
  if (header === null && rows.length === 0) return null;
  return { type: "table", caption: null, header, rows, pageStart: null, pageEnd: null };
}

/** Sanitized DOCX HTML to blocks: headings, paragraphs, list items as "- " paragraphs, tables. Exported for tests. */
export function docxHtmlToBlocks(html: string): Block[] {
  const safe = sanitizeHtml(html, { allowedTags: ALLOWED_TAGS, allowedAttributes: {}, allowedSchemes: [] });
  // keep words apart where block elements or line breaks meet: "<p>a</p><p>b</p>" in one cell reads "a b"
  const spaced = safe.replace(/<br\s*\/?>/giu, " ").replace(/<\/(?:p|h[1-6]|li|th|td)>/giu, "$& ");
  const blocks: Block[] = [];
  for (const node of parse(spaced).childNodes) {
    const name = tag(node);
    const level = HEADING.exec(name)?.[1];
    if (name === "ul" || name === "ol") listItems(node as HTMLElement, blocks);
    else if (name === "table") {
      const table = tableBlock(node as HTMLElement);
      if (table) blocks.push(table);
    } else {
      const text = clean(node.text);
      if (!text) continue;
      blocks.push(
        level ? { type: "heading", level: Number(level), text, page: null } : { type: "paragraph", text, page: null },
      );
    }
  }
  return blocks;
}
