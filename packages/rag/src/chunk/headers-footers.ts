import type { Block, Page } from "./blocks.js";

const EDGE_LINES = 2;
const MIN_PAGES = 3;
const MIN_SHARE = 0.5;

const normalizeLine = (line: string): string => line.trim().replace(/\d/gu, "#").replace(/\s+/gu, " ");
const collapse = (s: string): string => s.replace(/\s+/gu, " ").trim();

/** Indexes (into page.lines) of the first and last two non-blank lines. */
function edgeIndexes(lines: string[]): number[] {
  const nonBlank = lines.flatMap((l, i) => (l.trim() ? [i] : []));
  return [...new Set([...nonBlank.slice(0, EDGE_LINES), ...nonBlank.slice(-EDGE_LINES)])];
}

function stripFromBlocks(blocks: Block[], removed: string[]): Block[] {
  const out: Block[] = [];
  for (const b of blocks) {
    if (b.type === "table") {
      out.push(b);
      continue;
    }
    let text = collapse(b.text);
    let changed = true;
    while (changed && text) {
      changed = false;
      for (const line of removed) {
        if (text === line) text = "";
        else if (text.startsWith(`${line} `)) text = text.slice(line.length).trim();
        else if (text.endsWith(` ${line}`)) text = text.slice(0, -line.length).trim();
        else continue;
        changed = true;
      }
    }
    if (!text) continue;
    // keep the original text (with its line breaks) unless something was trimmed
    out.push(text === collapse(b.text) ? b : { ...b, text });
  }
  return out;
}

export function removeRepeatedHeadersFooters(pages: Page[]): Page[] {
  if (pages.length < MIN_PAGES) return pages;
  const pagesWithKey = new Map<string, number>();
  for (const p of pages) {
    const keys = new Set(edgeIndexes(p.lines).map((i) => normalizeLine(p.lines[i] ?? "")));
    for (const k of keys) pagesWithKey.set(k, (pagesWithKey.get(k) ?? 0) + 1);
  }
  const repeated = new Set(
    [...pagesWithKey].filter(([, n]) => n / pages.length >= MIN_SHARE).map(([k]) => k),
  );
  if (repeated.size === 0) return pages;

  return pages.map((p) => {
    const drop = new Set(edgeIndexes(p.lines).filter((i) => repeated.has(normalizeLine(p.lines[i] ?? ""))));
    if (drop.size === 0) return p;
    const removed = [...drop].map((i) => collapse(p.lines[i] ?? ""));
    return {
      ...p,
      lines: p.lines.filter((_, i) => !drop.has(i)),
      blocks: stripFromBlocks(p.blocks, removed),
    };
  });
}
