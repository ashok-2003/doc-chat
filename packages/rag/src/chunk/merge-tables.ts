import type { Block, Page } from "./blocks.js";

type Table = Extract<Block, { type: "table" }>;

const columns = (t: Table): number => t.header?.length ?? t.rows[0]?.length ?? 0;
const sameHeader = (a: string[], b: string[]): boolean => a.length === b.length && a.every((c, i) => c === b[i]);

function continues(prev: Table, next: Table): boolean {
  if (columns(prev) !== columns(next) || columns(prev) === 0) return false;
  return next.header === null || (prev.header !== null && sameHeader(prev.header, next.header));
}

/** Flattens pages into one block list, joining a table that continues from one page onto the next. */
export function mergeCrossPageTables(pages: Page[]): Block[] {
  const out: Block[] = [];
  pages.forEach((page, idx) => {
    const prevHadBlocks = idx > 0 && (pages[idx - 1]?.blocks.length ?? 0) > 0;
    page.blocks.forEach((block, i) => {
      const last = out[out.length - 1];
      if (i === 0 && prevHadBlocks && block.type === "table" && last?.type === "table" && continues(last, block)) {
        out[out.length - 1] = {
          ...last,
          rows: [...last.rows, ...block.rows],
          pageStart: last.pageStart ?? pages[idx - 1]?.pageNo ?? null,
          pageEnd: block.pageEnd ?? page.pageNo,
        };
        return;
      }
      out.push(block);
    });
  });
  return out;
}
