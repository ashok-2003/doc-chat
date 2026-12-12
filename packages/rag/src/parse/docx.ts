import mammoth from "mammoth";
import { NodeType, parse, type HTMLElement, type Node } from "node-html-parser";
import sanitizeHtml from "sanitize-html";
import type { Block } from "../chunk/blocks.js";
import { createRunFilter } from "./docx-hidden.js";
import { checkRelationships } from "./docx-rels.js";
import { checkDocxZip, readDocxParts, storedZip } from "./docx-zip.js";
import { CorruptFileError } from "./errors.js";

/** `flagged`: the document has visible white text, which the ingest marks on all its chunks. */
export type DocxResult = { blocks: Block[]; flagged: boolean };

/**
 * DOCX to blocks (no pages). Only the parts mammoth reads are inflated, under the size cap; their relationships must
 * name the default paths, so Word and mammoth read the same parts; runs Word does not show are removed; mammoth then
 * reads a stored zip of exactly those checked parts, and its HTML is sanitized and walked.
 */
export async function docxToBlocks(bytes: Uint8Array): Promise<DocxResult> {
  const verdict = await checkDocxZip(bytes);
  if (verdict !== "ok") throw new CorruptFileError(`The DOCX failed the zip check (${verdict}).`);
  const parts = await readDocxParts(bytes);
  const decode = (b: Buffer | undefined): string | undefined => (b ? new TextDecoder().decode(b) : undefined);
  let flagged = false;
  const checked = new Map<string, Buffer>();
  try {
    checkRelationships(decode(parts.get("_rels/.rels")), decode(parts.get("word/_rels/document.xml.rels")));
    const filter = createRunFilter(decode(parts.get("word/styles.xml")));
    for (const [name, data] of parts) {
      const { xml, white } = filter(decode(data)!); // every part, so a relationship cannot point mammoth at an unfiltered one
      flagged ||= white;
      checked.set(name, Buffer.from(xml));
    }
  } catch (cause) {
    if (cause instanceof CorruptFileError) throw cause;
    throw new CorruptFileError("The DOCX could not be read.", { cause });
  }
  let html: string;
  try {
    const result = await mammoth.convertToHtml(
      { buffer: await storedZip(checked) },
      {
        externalFileAccess: false, // never follow a linked file or URL from an untrusted document
        convertImage: mammoth.images.imgElement(() => Promise.resolve({ src: "" })), // media is never unpacked
      },
    );
    html = result.value;
  } catch (cause) {
    throw new CorruptFileError("The DOCX could not be read.", { cause });
  }
  return { blocks: docxHtmlToBlocks(html), flagged };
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
