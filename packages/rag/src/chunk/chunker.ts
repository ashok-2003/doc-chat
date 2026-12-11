import { RAG } from "@doc-chat/shared";
import type { Block, Chunk } from "./blocks.js";
import { countTokens, fits, hardSplit, splitSentences } from "./tokens.js";

const { minTokens, maxTokens, tableMaxTokens } = RAG.chunk;

type Table = Extract<Block, { type: "table" }>;

const escapeCell = (c: string): string =>
  c
    .replace(/\r?\n|\r/gu, " ")
    .replace(/\|/gu, "\\|")
    .trim();
const renderRow = (cells: string[]): string => `| ${cells.map(escapeCell).join(" | ")} |`;

/** Header row and separator row; a headerless table has neither. */
function tableHead(t: Table): string[] {
  if (!t.header) return [];
  return [renderRow(t.header), renderRow(t.header.map(() => "---"))];
}

function tableChunks(t: Table, headingPath: string[]): Omit<Chunk, "ordinal">[] {
  const head = tableHead(t);
  const base = { kind: "table" as const, headingPath, caption: t.caption, pageStart: t.pageStart, pageEnd: t.pageEnd };
  const make = (rows: string[]): Omit<Chunk, "ordinal"> => ({ ...base, content: [...head, ...rows].join("\n") });

  const all = t.rows.map(renderRow);
  const whole = make(all);
  if (fits(whole.content, tableMaxTokens)) return [whole];

  const headTokens = countTokens(head.join("\n"));
  const budget = Math.max(1, tableMaxTokens - headTokens - 1);
  const out: Omit<Chunk, "ordinal">[] = [];
  let cur: string[] = [];
  let curTokens = 0;
  const flush = (): void => {
    if (cur.length) out.push(make(cur));
    cur = [];
    curTokens = 0;
  };
  for (const row of all) {
    // a row too big for one chunk is cut into pieces (cell structure is lost, which is the last resort)
    const pieces = fits(row, budget) ? [row] : hardSplit(row, budget);
    for (const piece of pieces) {
      const n = countTokens(piece) + 1;
      if (cur.length && curTokens + n > budget) flush();
      cur.push(piece);
      curTokens += n;
      // the sum of parts is an estimate: verify the joined text and back off if it is over
      while (cur.length > 1 && countTokens(make(cur).content) > tableMaxTokens) {
        const moved = cur.pop() as string;
        flush();
        cur = [moved];
        curTokens = countTokens(moved) + 1;
      }
    }
  }
  flush();
  return out;
}

type Atom = { text: string; sep: string; page: number | null; split: boolean };

/** Packs prose into chunks of minTokens..maxTokens within one heading section. */
class ProsePacker {
  private text = "";
  private tokens = 0;
  private pages: number[] = [];

  constructor(private readonly emit: (content: string, pages: number[]) => void) {}

  add(atom: Atom): void {
    const candidate = this.text ? this.text + atom.sep + atom.text : atom.text;
    if (fits(candidate, maxTokens)) {
      this.text = candidate;
      this.tokens = countTokens(candidate);
      if (atom.page !== null) this.pages.push(atom.page);
      return;
    }
    if (this.text && this.tokens >= minTokens) {
      this.flush();
      this.add({ ...atom, sep: "" });
      return;
    }
    if (!atom.split) {
      // below the minimum (or empty): fill the chunk with this unit's sentences instead of flushing small
      const sentences = splitSentences(atom.text);
      const parts = sentences.length > 1 ? sentences : hardSplit(atom.text, maxTokens);
      if (parts.length > 1 || (parts[0] !== undefined && parts[0] !== atom.text)) {
        parts.forEach((p, i) => this.add({ text: p, sep: i === 0 ? atom.sep : " ", page: atom.page, split: true }));
        return;
      }
    }
    if (this.text) {
      this.flush();
      this.add({ ...atom, sep: "" });
      return;
    }
    // alone and still over the limit: a single sentence that must be cut at words or characters
    for (const p of hardSplit(atom.text, maxTokens)) {
      this.add({ text: p, sep: " ", page: atom.page, split: true });
    }
  }

  flush(): void {
    if (this.text) this.emit(this.text, this.pages);
    this.text = "";
    this.tokens = 0;
    this.pages = [];
  }
}

export function chunkBlocks(blocks: Block[]): Chunk[] {
  const out: Chunk[] = [];
  let path: string[] = [];
  const push = (c: Omit<Chunk, "ordinal">): void => {
    out.push({ ...c, ordinal: out.length });
  };
  const packerFor = (headingPath: string[]): ProsePacker =>
    new ProsePacker((content, pages) =>
      push({
        kind: "text",
        content,
        headingPath,
        caption: null,
        pageStart: pages.length ? Math.min(...pages) : null,
        pageEnd: pages.length ? Math.max(...pages) : null,
      }),
    );

  let packer = packerFor(path);
  for (const b of blocks) {
    if (b.type === "heading") {
      packer.flush();
      path = [...path.slice(0, Math.max(0, b.level - 1)), b.text];
      packer = packerFor(path);
    } else if (b.type === "paragraph") {
      const text = b.text.trim();
      if (text) packer.add({ text, sep: "\n\n", page: b.page, split: false });
    } else {
      packer.flush();
      for (const c of tableChunks(b, path)) push(c);
    }
  }
  packer.flush();
  return out;
}
