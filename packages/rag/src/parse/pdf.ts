import { getDocumentProxy, getResolvedPDFJS } from "unpdf";
import type { Block, Page } from "../chunk/blocks.js";
import { CorruptFileError, EncryptedPdfError } from "./errors.js";

export type PdfInfo = { pages: number; encrypted: boolean };
export type TextLayerPage = Page & {
  text: string;
  charCount: number;
  hasInvisibleText: boolean;
  textCoverage: number;
  imageCoverage: number;
};

export type PdfDocument = Awaited<ReturnType<typeof getDocumentProxy>>;
type Ops = Awaited<ReturnType<typeof getResolvedPDFJS>>["OPS"];
type Matrix = readonly [number, number, number, number, number, number];
type Box = { x0: number; y0: number; x1: number; y1: number };
/** The page in viewport space (scale 1, /Rotate applied, origin top-left): `base` maps PDF user space onto it. */
type Frame = { width: number; height: number; base: Matrix };
type Item = { str: string; x: number; y: number; width: number; height: number; box: Box; chars: number };
type Line = { text: string; y: number; height: number; heading: boolean };
type PageLayout = Omit<TextLayerPage, "blocks" | "lines" | "text"> & { lines: Line[] };

const MIN_TEXT_HEIGHT = 1; // pt; smaller text is unreadable, so it counts as hidden
const MIN_ON_PAGE = 0.5; // share of a text item's box that must lie on the page
const SAME_LINE = 0.5; // baselines within half the taller item's height share a line
const WORD_GAP = 0.15; // a horizontal gap over 0.15 x the item height between items is a space
const HEADING_RATIO = 1.25; // heading: line height >= 1.25 x the page's median body height
const PARAGRAPH_GAP = 1.5; // new paragraph when baselines are more than 1.5 line heights apart
const MAX_HEADING_LEVEL = 6;
const MIN_ADVANCE = 0.05; // x the item height: narrower average advance per character (Tz 0, Tz 1) counts as hidden
const MAX_IMAGE_PIXELS = 2 ** 24; // pdf.js skips decoding larger images: a memory guard for untrusted files

const OPEN_OPTIONS = {
  isEvalSupported: false, // a no-op in pdf.js 6.5 (no eval path left); kept in case a later build brings one back
  disableFontFace: true,
  useSystemFonts: false,
  enableXfa: false,
  maxImageSize: MAX_IMAGE_PIXELS,
  verbosity: 0, // errors only: warnings about malformed input would flood the logs
};

/** Opens a PDF with the hardened options; the page router and renderer open their own copy through this. */
export async function openPdf(bytes: Uint8Array): Promise<PdfDocument> {
  try {
    return await getDocumentProxy(new Uint8Array(bytes), OPEN_OPTIONS); // pdf.js detaches its input: hand it a copy
  } catch (cause) {
    if (cause instanceof Error && cause.name === "PasswordException") {
      throw new EncryptedPdfError("This PDF is password-protected.", { cause });
    }
    throw new CorruptFileError("The PDF could not be read.", { cause });
  }
}

/** Page count, or encrypted when the PDF needs a password to open. Owner-password-only PDFs open and count as not encrypted. */
export async function inspectPdf(bytes: Uint8Array): Promise<PdfInfo> {
  let pdf: PdfDocument;
  try {
    pdf = await openPdf(bytes);
  } catch (e) {
    if (e instanceof EncryptedPdfError) return { pages: 0, encrypted: true };
    throw e;
  }
  const pages = pdf.numPages;
  await pdf.loadingTask.destroy();
  return { pages, encrypted: false };
}

/**
 * The text layer of every page, without hidden text: items under 1 pt high, squeezed to (almost) no width, or mostly off
 * the page are dropped. Invisible text (any render mode pdf.js paints as nothing) stays but flags the page for the AI
 * page reader; Task 17 never chunks a flagged page's text layer.
 */
export async function readPdfTextLayer(bytes: Uint8Array): Promise<TextLayerPage[]> {
  const pdf = await openPdf(bytes);
  try {
    const { OPS } = await getResolvedPDFJS();
    const layouts: PageLayout[] = [];
    for (let n = 1; n <= pdf.numPages; n++) layouts.push(await readPage(pdf, n, OPS));
    const levels = headingLevels(layouts);
    return layouts.map(({ lines, ...page }) => ({
      ...page,
      blocks: toBlocks(lines, page.pageNo, levels),
      lines: lines.map((l) => l.text),
      text: lines.map((l) => l.text).join("\n"),
    }));
  } catch (cause) {
    throw new CorruptFileError("The PDF could not be read.", { cause });
  } finally {
    await pdf.loadingTask.destroy();
  }
}

async function readPage(pdf: PdfDocument, pageNo: number, ops: Ops): Promise<PageLayout> {
  const page = await pdf.getPage(pageNo);
  try {
    const viewport = page.getViewport({ scale: 1 });
    const frame: Frame = {
      width: viewport.width,
      height: viewport.height,
      base: viewport.transform as unknown as Matrix,
    };
    const { items, styles } = await page.getTextContent();
    const kept = items.flatMap((it) =>
      "str" in it ? keepItem(it, frame, styles[it.fontName]?.vertical === true) : [],
    );
    const { imageArea, hasInvisibleText } = scanOperators(await page.getOperatorList(), ops, frame);
    const pageArea = frame.width * frame.height;
    const share = (a: number): number => (pageArea > 0 ? Math.min(1, a / pageArea) : 0);
    const bodyHeight = medianHeight(kept);
    return {
      pageNo,
      lines: groupLines(kept).map((l) => ({ ...l, heading: l.height >= HEADING_RATIO * bodyHeight })),
      charCount: kept.reduce((n, it) => n + it.chars, 0),
      hasInvisibleText,
      textCoverage: share(kept.reduce((a, it) => a + clippedArea(it.box, frame), 0)),
      imageCoverage: share(imageArea),
    };
  } finally {
    page.cleanup();
  }
}

// ---- geometry ----

/** a x b, where b applies first (as `cm` concatenates onto the current matrix). */
const multiply = (a: Matrix, b: Matrix): Matrix => [
  a[0] * b[0] + a[2] * b[1],
  a[1] * b[0] + a[3] * b[1],
  a[0] * b[2] + a[2] * b[3],
  a[1] * b[2] + a[3] * b[3],
  a[0] * b[4] + a[2] * b[5] + a[4],
  a[1] * b[4] + a[3] * b[5] + a[5],
];

const boundsOf = (xs: number[], ys: number[]): Box => ({
  x0: Math.min(...xs),
  x1: Math.max(...xs),
  y0: Math.min(...ys),
  y1: Math.max(...ys),
});

const area = (b: Box): number => (b.x1 - b.x0) * (b.y1 - b.y0);

function clippedArea(b: Box, frame: Frame): number {
  const w = Math.min(b.x1, frame.width) - Math.max(b.x0, 0);
  const h = Math.min(b.y1, frame.height) - Math.max(b.y0, 0);
  return w > 0 && h > 0 ? w * h : 0;
}

/** Images are painted into the unit square of the current matrix. */
const unitSquare = ([a, b, c, d, e, f]: Matrix): Box =>
  boundsOf([e, a + e, c + e, a + c + e], [f, b + f, d + f, b + d + f]);

// ---- text items and lines ----

const countChars = (s: string): number => Array.from(s.replace(/\s/gu, "")).length;
const round = (h: number): number => Math.round(h * 2) / 2;

function keepItem(
  it: { str: string; transform: number[]; width: number; height: number },
  frame: Frame,
  vertical: boolean,
): Item[] {
  const chars = countChars(it.str);
  // pdf.js reports a vertical font's size as the item width and its advance down the column as the height
  const [size, advance] = vertical ? [it.width, it.height] : [it.height, it.width];
  if (chars === 0 || !(size >= MIN_TEXT_HEIGHT)) return [];
  if (!(advance >= MIN_ADVANCE * size * Array.from(it.str).length)) return [];
  const m = multiply(frame.base, it.transform as unknown as Matrix);
  const [x, y] = [m[4], m[5]]; // baseline start
  const angle = Math.atan2(m[1], m[0]);
  const along = [Math.cos(angle) * it.width, Math.sin(angle) * it.width] as const;
  const up = [Math.sin(angle) * it.height, -Math.cos(angle) * it.height] as const; // toward the top of the glyphs
  const box = boundsOf(
    [x, x + along[0], x + up[0], x + along[0] + up[0]],
    [y, y + along[1], y + up[1], y + along[1] + up[1]],
  );
  if (clippedArea(box, frame) < MIN_ON_PAGE * area(box)) return [];
  return [{ str: it.str, x, y, width: it.width, height: round(it.height), box, chars }];
}

/** Character-weighted median item height: the body text size of the page. */
function medianHeight(items: Item[]): number {
  const total = items.reduce((n, it) => n + it.chars, 0);
  let seen = 0;
  for (const it of [...items].sort((a, b) => a.height - b.height)) {
    seen += it.chars;
    if (seen * 2 >= total) return it.height;
  }
  return 0;
}

/** Groups items on similar baselines into lines, top to bottom, each read left to right. */
function groupLines(items: Item[]): Omit<Line, "heading">[] {
  const groups: { items: Item[]; y: number; height: number }[] = [];
  for (const it of [...items].sort((a, b) => a.y - b.y || a.x - b.x)) {
    const g = groups.at(-1);
    if (g && Math.abs(it.y - g.y) <= SAME_LINE * Math.max(g.height, it.height)) {
      g.items.push(it);
      if (it.height > g.height) Object.assign(g, { y: it.y, height: it.height }); // the tallest item sets the baseline
    } else groups.push({ items: [it], y: it.y, height: it.height });
  }
  return groups.map((g) => {
    let text = "";
    let end = -Infinity;
    const charsByHeight = new Map<number, number>();
    for (const it of g.items.sort((a, b) => a.x - b.x)) {
      if (text && it.x - end > WORD_GAP * it.height) text += " ";
      text += it.str;
      end = Math.max(end, it.x + it.width);
      charsByHeight.set(it.height, (charsByHeight.get(it.height) ?? 0) + it.chars);
    }
    // a line is as high as most of its characters
    const [height] = [...charsByHeight].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0] ?? [g.height];
    return { text: text.replace(/\s+/gu, " ").trim(), y: g.y, height };
  });
}

/** Heading level by size rank across the whole document, so a section heading keeps its level on every page. */
function headingLevels(pages: PageLayout[]): Map<number, number> {
  const sizes = [...new Set(pages.flatMap((p) => p.lines.filter((l) => l.heading).map((l) => l.height)))];
  return new Map(sizes.sort((a, b) => b - a).map((s, i) => [s, Math.min(i + 1, MAX_HEADING_LEVEL)]));
}

/** Headings (adjacent same-size heading lines merge) and paragraphs split on vertical gaps, their lines joined by "\n". */
function toBlocks(lines: Line[], page: number, levels: Map<number, number>): Block[] {
  const blocks: Block[] = [];
  let prev: Line | undefined;
  for (const line of lines) {
    const last = blocks.at(-1);
    const near = prev !== undefined && line.y - prev.y <= PARAGRAPH_GAP * Math.max(prev.height, line.height);
    if (line.heading) {
      if (near && prev?.heading && prev.height === line.height && last?.type === "heading")
        last.text += ` ${line.text}`;
      else blocks.push({ type: "heading", level: levels.get(line.height) ?? 1, text: line.text, page });
    } else if (near && !prev?.heading && last?.type === "paragraph") last.text += `\n${line.text}`;
    else blocks.push({ type: "paragraph", text: line.text, page });
    prev = line;
  }
  return blocks;
}

// ---- operator list ----

/** Image area painted on the page (viewport space, clipped, summed) and whether any text is drawn invisibly. */
function scanOperators(
  list: { fnArray: number[]; argsArray: unknown[] },
  ops: Ops,
  frame: Frame,
): { imageArea: number; hasInvisibleText: boolean } {
  const stack: Matrix[] = [];
  let ctm = frame.base;
  let imageArea = 0;
  let hasInvisibleText = false;
  const paint = (m: Matrix): void => {
    imageArea += clippedArea(unitSquare(m), frame);
  };
  list.fnArray.forEach((fn, i) => {
    const args = (list.argsArray[i] ?? []) as unknown[];
    switch (fn) {
      case ops.save:
        stack.push(ctm);
        break;
      case ops.restore:
      case ops.paintFormXObjectEnd:
      case ops.endAnnotation:
        ctm = stack.pop() ?? ctm;
        break;
      case ops.transform:
        ctm = multiply(ctm, args as unknown as Matrix);
        break;
      case ops.paintFormXObjectBegin: // [matrix, bbox]
        stack.push(ctm);
        if (args[0]) ctm = multiply(ctm, args[0] as Matrix);
        break;
      case ops.beginAnnotation: // [id, rect, transform, matrix, ...], placed relative to the page
        stack.push(ctm);
        ctm = multiply(multiply(frame.base, args[2] as Matrix), args[3] as Matrix);
        break;
      case ops.setTextRenderingMode:
        // pdf.js paints with (mode & 3), so 3, 7, 11, -1, 3.5 ... all draw nothing; & applies ToInt32 as pdf.js does
        if ((Number(args[0]) & 3) === 3) hasInvisibleText = true;
        break;
      case ops.paintImageXObject:
      case ops.paintInlineImageXObject:
      case ops.paintImageMaskXObject:
      case ops.paintSolidColorImageMask:
        paint(ctm);
        break;
      case ops.paintImageXObjectRepeat: {
        const [, sx, sy, at] = args as [unknown, number, number, ArrayLike<number>];
        for (let j = 0; j + 1 < at.length; j += 2) paint(multiply(ctm, [sx, 0, 0, sy, at[j]!, at[j + 1]!]));
        break;
      }
      case ops.paintImageMaskXObjectRepeat: {
        const [, sx, kx, ky, sy, at] = args as [unknown, number, number, number, number, ArrayLike<number>];
        for (let j = 0; j + 1 < at.length; j += 2) paint(multiply(ctm, [sx, kx, ky, sy, at[j]!, at[j + 1]!]));
        break;
      }
      case ops.paintImageMaskXObjectGroup:
        for (const img of args[0] as { transform: Matrix }[]) paint(multiply(ctm, img.transform));
        break;
      case ops.paintInlineImageXObjectGroup:
        for (const part of args[1] as { transform: Matrix }[]) paint(multiply(ctm, part.transform));
        break;
    }
  });
  return { imageArea, hasInvisibleText };
}
