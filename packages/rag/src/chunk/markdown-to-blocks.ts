import { marked, type Token, type Tokens } from "marked";
import { parse, type HTMLElement } from "node-html-parser";
import type { Block } from "./blocks.js";

const clean = (s: string): string => s.replace(/\s+/gu, " ").trim();

function htmlTables(html: string, page: number | null): Block[] {
  const root = parse(html);
  const blocks: Block[] = [];
  for (const table of root.querySelectorAll("table")) {
    const caption = table.querySelector("caption");
    const rows: string[][] = [];
    let header: string[] | null = null;
    for (const tr of table.querySelectorAll("tr")) {
      const cells = tr.childNodes.filter(
        (n): n is HTMLElement => "tagName" in n && ["TH", "TD"].includes(String(n.tagName).toUpperCase()),
      );
      if (cells.length === 0) continue;
      const texts = cells.map((c) => clean(c.text));
      const allTh = cells.every((c) => String(c.tagName).toUpperCase() === "TH");
      if (header === null && rows.length === 0 && allTh) header = texts;
      else rows.push(texts);
    }
    if (header === null && rows.length === 0) continue;
    blocks.push({
      type: "table",
      caption: caption ? clean(caption.text) || null : null,
      header,
      rows,
      pageStart: page,
      pageEnd: page,
    });
  }
  return blocks;
}

function htmlToBlocks(html: string, page: number | null): Block[] {
  if (/<table[\s>]/iu.test(html)) return htmlTables(html, page);
  const text = clean(parse(html).text);
  return text ? [{ type: "paragraph", text, page }] : [];
}

function tableTokenToBlock(t: Tokens.Table, page: number | null): Block {
  return {
    type: "table",
    caption: null,
    header: t.header.map((c) => clean(c.text)),
    rows: t.rows.map((r) => r.map((c) => clean(c.text))),
    pageStart: page,
    pageEnd: page,
  };
}

/** Markdown (PDF text layer or AI-read page) to blocks. HTML tables are parsed into table blocks. */
export function markdownToBlocks(md: string, page: number | null): Block[] {
  const tokens = marked.lexer(md);
  const blocks: Block[] = [];
  let htmlBuf = "";
  const flushHtml = (): void => {
    if (htmlBuf) blocks.push(...htmlToBlocks(htmlBuf, page));
    htmlBuf = "";
  };
  const open = (s: string): number => (s.match(/<table[\s>]/giu) ?? []).length - (s.match(/<\/table>/giu) ?? []).length;

  for (const tok of tokens as Token[]) {
    // an HTML table containing blank lines is lexed as several tokens: glue them until it closes
    if (htmlBuf && open(htmlBuf) > 0) {
      htmlBuf += tok.raw;
      if (open(htmlBuf) <= 0) flushHtml();
      continue;
    }
    switch (tok.type) {
      case "heading":
        blocks.push({ type: "heading", level: tok.depth, text: clean(tok.text), page });
        break;
      case "paragraph":
      case "text": {
        const text = tok.text.trim();
        if (text) blocks.push({ type: "paragraph", text, page });
        break;
      }
      case "list":
      case "blockquote":
      case "code": {
        const text = tok.raw.trim();
        if (text) blocks.push({ type: "paragraph", text, page });
        break;
      }
      case "table":
        blocks.push(tableTokenToBlock(tok as Tokens.Table, page));
        break;
      case "html":
        htmlBuf = tok.raw;
        if (open(htmlBuf) <= 0) flushHtml();
        break;
      default:
        break;
    }
  }
  flushHtml();
  return blocks;
}
