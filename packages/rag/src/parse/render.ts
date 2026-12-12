import { renderPageAsImage } from "unpdf";
import { openPdf } from "./pdf.js";

const SCALE = 2;
const MAX_SIDE_PX = 4096; // a page with a huge MediaBox must not allocate a huge canvas
const MIN_SCALE = 0.25;
/**
 * Gemini caps an inline request at 20 MB in total and base64 adds a third: a PNG over 14 MB (18.7 MB as base64, leaving
 * room for the prompt and text hint) is rendered again at a smaller scale.
 */
export const MAX_PNG_BYTES = 14_000_000;

export type PageRenderer = {
  /** The page as a PNG at scale 2 (smaller for very large pages); rendered once, then remembered until released. */
  png(pageNo: number): Promise<Uint8Array>;
  /** Forgets a page's PNG (its memory), once it is hashed and read. */
  release(pageNo: number): void;
  close(): Promise<void>;
};

/** Opens the PDF once for any number of page renders. */
export async function openPageRenderer(bytes: Uint8Array, opts: { maxBytes?: number } = {}): Promise<PageRenderer> {
  const maxBytes = opts.maxBytes ?? MAX_PNG_BYTES;
  const pdf = await openPdf(bytes);
  const made = new Map<number, Promise<Uint8Array>>();
  const render = async (pageNo: number): Promise<Uint8Array> => {
    const page = await pdf.getPage(pageNo);
    const { width, height } = page.getViewport({ scale: 1 });
    page.cleanup();
    let scale = Math.min(SCALE, MAX_SIDE_PX / Math.max(width, height, 1));
    for (;;) {
      const png = await renderPageAsImage(pdf, pageNo, { canvasImport: () => import("@napi-rs/canvas"), scale });
      if (png.length <= maxBytes || scale <= MIN_SCALE) return png;
      scale = Math.max(MIN_SCALE, scale / 1.5);
    }
  };
  return {
    png(pageNo) {
      let p = made.get(pageNo);
      if (!p) {
        p = render(pageNo);
        made.set(pageNo, p);
        p.catch(() => made.delete(pageNo)); // a failed render is tried again
      }
      return p;
    },
    release: (pageNo) => void made.delete(pageNo),
    close: () => pdf.loadingTask.destroy().then(() => undefined),
  };
}

/** One page as a PNG (opens the PDF just for it). */
export async function renderPagePng(bytes: Uint8Array, pageNo: number): Promise<Uint8Array> {
  const renderer = await openPageRenderer(bytes);
  try {
    return await renderer.png(pageNo);
  } finally {
    await renderer.close();
  }
}
