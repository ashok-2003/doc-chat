import { renderPageAsImage } from "unpdf";
import { openPdf } from "./pdf.js";

const SCALE = 2;
const MAX_SIDE_PX = 4096; // a page with a huge MediaBox must not allocate a huge canvas

/** One page as a PNG at scale 2 (smaller for very large pages), for the AI page reader and for hashing scans. */
export async function renderPagePng(bytes: Uint8Array, pageNo: number): Promise<Uint8Array> {
  const pdf = await openPdf(bytes);
  try {
    const page = await pdf.getPage(pageNo);
    const { width, height } = page.getViewport({ scale: 1 });
    page.cleanup();
    const scale = Math.min(SCALE, MAX_SIDE_PX / Math.max(width, height, 1));
    return await renderPageAsImage(pdf, pageNo, { canvasImport: () => import("@napi-rs/canvas"), scale });
  } finally {
    await pdf.loadingTask.destroy();
  }
}
