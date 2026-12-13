// PDF parsing in a worker thread (spec §5: time and memory limits on the worker). pdf.js, LiteParse and the canvas
// renderer run on untrusted bytes: a hostile file can burn memory or time. They run here, in a thread with a heap cap and
// deadlines, so the main thread keeps only the database, the AI calls and the orchestration of the other ingests. A
// deadline or a crash terminates the thread and fails the version (IsolationError, which the ingest maps to a
// non-retryable "We couldn't process this file."); the other jobs of the worker never notice.
//
// DOCX, TXT and MD run in the same kind of thread (job "parse-document"): bytes in, blocks out, under the same heap cap
// and deadline, so a huge text or a zip full of XML cannot take the main thread (which on Render also serves the API) down.
//
// One file, two roles, like the API's inspect-worker. In the main thread it exports `openPdfIsolated`; started as a Worker
// (workerData.job === "ingest-pdf") it reads the PDF, answers with the text layer and the page routes, then renders the
// pages it is asked for.
//
// Moving data: the PDF's bytes are copied once and the copy is transferred (not cloned) into the thread; each rendered
// PNG is transferred back. Text layers and routes are small and are cloned.
//
// Running TypeScript in the thread: as in the API, a plain Worker does not get tsx's loader, so a `.ts` entry starts the
// Worker with `execArgv: ["--import", "tsx"]` (the worker runs under tsx in dev, tests and the Docker image). A compiled
// `.js` build needs no flag.
//
// Limits: the heap cap covers the JS heap only; the canvas' native memory is not capped, so a render of a huge page is
// bounded by the 30 s deadline and by render.ts's pixel limits instead.
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import {
  CorruptFileError,
  docxToBlocks,
  EncryptedPdfError,
  inspectPdf,
  openPageRenderer,
  readPdfTextLayer,
  routePages,
  textToBlocks,
  type Block,
  type PageRenderer,
  type PageRoute,
  type TextLayerPage,
} from "@doc-chat/rag";
import { LIMITS, positiveIntFromEnv } from "@doc-chat/shared";
import { ValidationError } from "./errors.js";

export type PdfLimits = {
  /** Wall-clock deadline for reading the whole document: text layer and routing. */
  extractMs: number;
  /** Wall-clock deadline for rendering one page. */
  renderMs: number;
  /** Heap cap of the thread (old generation), in MB. */
  heapMb: number;
};
/**
 * The defaults, overridable for a small host: PDF_HEAP_MB (heap cap), PDF_EXTRACT_MS and PDF_RENDER_MS (deadlines; on
 * Render's 0.1 CPU a 114-page PDF's text layer takes about 52 s).
 */
export const pdfLimitsFromEnv = (env: NodeJS.ProcessEnv): PdfLimits => ({
  extractMs: positiveIntFromEnv(env.PDF_EXTRACT_MS, 120_000),
  renderMs: positiveIntFromEnv(env.PDF_RENDER_MS, 30_000),
  heapMb: positiveIntFromEnv(env.PDF_HEAP_MB, 512),
});
export const DEFAULT_PDF_LIMITS: PdfLimits = pdfLimitsFromEnv(process.env);

/** The thread ran out of time or memory, or died: the file is too much for the worker, and a retry would only repeat it. */
export class IsolationError extends Error {
  constructor(reason: "timeout" | "crash") {
    super(`PDF processing ${reason}.`);
    this.name = "PdfIsolationError";
  }
}

type ToThread = { type: "render"; id: number; pageNo: number };
type FromThread =
  | { type: "ready"; layer: TextLayerPage[]; routes: PageRoute[] }
  | { type: "refused"; reason: "encrypted" | "corrupt" | "too_many_pages"; pages?: number }
  | { type: "png"; id: number; png: Uint8Array }
  | { type: "render_failed"; id: number };

/** A buffer the thread can transfer without copying: the bytes' own, when they fill it. */
const transferable = (u8: Uint8Array): Uint8Array =>
  u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength && u8.buffer instanceof ArrayBuffer
    ? u8
    : new Uint8Array(u8);

// ---- the thread ----

if (!isMainThread && parentPort && (workerData as { job?: string } | null)?.job === "ingest-pdf") {
  const port = parentPort;
  const bytes = (workerData as { bytes: Uint8Array }).bytes;
  const send = (m: FromThread, transfer: ArrayBuffer[] = []): void => port.postMessage(m, transfer);
  try {
    const info = await inspectPdf(bytes);
    if (info.encrypted) send({ type: "refused", reason: "encrypted" });
    else if (info.pages > LIMITS.file.maxPages) send({ type: "refused", reason: "too_many_pages", pages: info.pages });
    else {
      const layer = await readPdfTextLayer(bytes);
      const routes = await routePages(bytes, layer);
      const renderer = await openPageRenderer(bytes);
      port.on("message", (m: ToThread) => {
        void renderer.png(m.pageNo).then(
          (png) => {
            renderer.release(m.pageNo); // the main thread keeps the page's PNG, not this one
            const out = transferable(png);
            send({ type: "png", id: m.id, png: out }, [out.buffer as ArrayBuffer]);
          },
          () => send({ type: "render_failed", id: m.id }),
        );
      });
      send({ type: "ready", layer, routes });
    }
  } catch (error) {
    send({ type: "refused", reason: error instanceof EncryptedPdfError ? "encrypted" : "corrupt" });
  }
}

// The thread of a DOCX, TXT or MD file.
if (!isMainThread && parentPort && (workerData as { job?: string } | null)?.job === "parse-document") {
  const port = parentPort;
  const { bytes, kind } = workerData as { bytes: Uint8Array; kind: DocumentKind };
  try {
    if (kind === "docx") {
      const { blocks, flagged } = await docxToBlocks(bytes);
      port.postMessage({ type: "blocks", blocks, flagged } satisfies TextFromThread);
    } else {
      const blocks = textToBlocks(new TextDecoder("utf-8").decode(bytes), kind);
      port.postMessage({ type: "blocks", blocks, flagged: false } satisfies TextFromThread);
    }
  } catch (error) {
    // A corrupt file is the file's fault; anything else is the thread's, and is left to crash it (IsolationError).
    if (!(error instanceof CorruptFileError)) throw error;
    port.postMessage({ type: "corrupt", message: error.message } satisfies TextFromThread);
  }
}

// ---- the main thread ----

export type DocumentKind = "docx" | "txt" | "md";
type TextFromThread = { type: "blocks"; blocks: Block[]; flagged: boolean } | { type: "corrupt"; message: string };

/**
 * Parses a DOCX, TXT or MD file in a worker thread with the PDF thread's heap cap and extraction deadline. `flagged` is
 * true when a DOCX has visible white text. Throws CorruptFileError, or IsolationError when the thread ran out of time or
 * memory. `bytes` is not detached or changed.
 */
export function parseDocumentIsolated(
  bytes: Uint8Array,
  kind: DocumentKind,
  limits: PdfLimits = DEFAULT_PDF_LIMITS,
): Promise<{ blocks: Block[]; flagged: boolean }> {
  const copy = new Uint8Array(bytes);
  const isTs = import.meta.url.endsWith(".ts");
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { job: "parse-document", bytes: copy, kind },
    transferList: [copy.buffer as ArrayBuffer],
    resourceLimits: { maxOldGenerationSizeMb: limits.heapMb },
    ...(isTs && { execArgv: ["--import", "tsx"] }),
  });
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (done: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      done();
    };
    const timer = setTimeout(() => finish(() => reject(new IsolationError("timeout"))), limits.extractMs);
    worker.on("message", (m: TextFromThread) =>
      finish(() =>
        m.type === "blocks"
          ? resolve({ blocks: m.blocks, flagged: m.flagged })
          : reject(new CorruptFileError(m.message)),
      ),
    );
    worker.on("error", () => finish(() => reject(new IsolationError("crash"))));
    worker.on("exit", () => finish(() => reject(new IsolationError("crash"))));
  });
}

export type IsolatedPdf = {
  layer: TextLayerPage[];
  routes: PageRoute[];
  /** Renders pages in the thread; a page is rendered once, then remembered until released. */
  renderer: PageRenderer;
  /** Ends the thread. */
  close(): Promise<void>;
};

/**
 * Reads the PDF's text layer and page routes in a worker thread and returns them with a renderer that works in the same
 * thread. Throws EncryptedPdfError, CorruptFileError, a ValidationError for too many pages, or IsolationError when the
 * thread ran out of time or memory. `bytes` is not detached or changed.
 */
export async function openPdfIsolated(bytes: Uint8Array, limits: PdfLimits = DEFAULT_PDF_LIMITS): Promise<IsolatedPdf> {
  const copy = new Uint8Array(bytes); // the one copy: it moves into the thread, so the caller's bytes stay whole
  const isTs = import.meta.url.endsWith(".ts");
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { job: "ingest-pdf", bytes: copy },
    transferList: [copy.buffer as ArrayBuffer],
    resourceLimits: { maxOldGenerationSizeMb: limits.heapMb },
    ...(isTs && { execArgv: ["--import", "tsx"] }),
  });

  type Waiting = { resolve(png: Uint8Array): void; reject(error: Error): void; timer: NodeJS.Timeout };
  const waiting = new Map<number, Waiting>();
  let dead: IsolationError | null = null;
  let startup: { resolve(m: FromThread): void; reject(error: Error): void } | null = null;
  let startTimer: NodeJS.Timeout | undefined;

  const die = (reason: "timeout" | "crash"): void => {
    if (dead) return;
    dead = new IsolationError(reason);
    clearTimeout(startTimer);
    void worker.terminate();
    startup?.reject(dead);
    for (const w of waiting.values()) {
      clearTimeout(w.timer);
      w.reject(dead);
    }
    waiting.clear();
  };

  worker.on("message", (m: FromThread) => {
    if (m.type === "ready" || m.type === "refused") return startup?.resolve(m);
    const w = waiting.get(m.id);
    if (!w) return;
    waiting.delete(m.id);
    clearTimeout(w.timer);
    if (m.type === "png") w.resolve(m.png);
    else w.reject(new Error("The page could not be rendered."));
  });
  worker.on("error", () => die("crash")); // out of memory, or an uncaught error in the thread
  worker.on("exit", () => die("crash")); // a no-op once the thread was ended on purpose or already counted

  const first = await new Promise<FromThread>((resolve, reject) => {
    startup = { resolve, reject };
    startTimer = setTimeout(() => die("timeout"), limits.extractMs);
  });
  clearTimeout(startTimer);
  const close = async (): Promise<void> => {
    dead ??= new IsolationError("crash"); // from here on any late call fails
    await worker.terminate();
  };
  if (first.type === "refused") {
    await close();
    if (first.reason === "encrypted") throw new EncryptedPdfError("This PDF is password-protected.");
    if (first.reason === "too_many_pages")
      throw new ValidationError(`This PDF has ${first.pages} pages; the limit is ${LIMITS.file.maxPages}.`);
    throw new CorruptFileError("The PDF could not be read.");
  }
  if (first.type !== "ready") throw new IsolationError("crash");

  let nextId = 0;
  const made = new Map<number, Promise<Uint8Array>>();
  const render = (pageNo: number): Promise<Uint8Array> =>
    new Promise((resolve, reject) => {
      if (dead) return reject(dead);
      const id = nextId++;
      const timer = setTimeout(() => die("timeout"), limits.renderMs);
      waiting.set(id, { resolve, reject, timer });
      worker.postMessage({ type: "render", id, pageNo } satisfies ToThread);
    });
  const renderer: PageRenderer = {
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
    close: async () => undefined,
  };
  return { layer: first.layer, routes: first.routes, renderer, close };
}
