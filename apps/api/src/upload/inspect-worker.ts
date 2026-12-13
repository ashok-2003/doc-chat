// PDF inspection in a worker thread: pdf.js runs on untrusted bytes, so a hostile file can burn memory or time. The
// worker has a 256 MB heap cap and a 10 s deadline by default; either one ends the worker, never the API.
//
// One file, two roles. In the main thread it exports `inspectPdfFile`; started as a Worker (workerData.job ===
// "inspect-pdf") it reads the temp file at workerData.path itself, so no multi-MB buffer is copied across threads.
//
// Running TypeScript in the worker: the API always runs under tsx (`tsx src/server.ts`, and vitest for tests), but a
// plain Worker does not get tsx's loader, and Node's own type stripping cannot follow `.js` imports to `.ts` sources
// in the workspace packages. So when this file is a `.ts` file the Worker is started with `execArgv: ["--import",
// "tsx"]`. A compiled `.js` build needs no flag.
import { readFile } from "node:fs/promises";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { EncryptedPdfError, inspectPdf } from "@doc-chat/rag";
import { positiveIntFromEnv } from "@doc-chat/shared";

/** The inspection deadline; INSPECT_TIMEOUT_MS raises it on a slow host (Render's free 0.1 CPU needs about 25 s for a 1.3 MB PDF). */
export const INSPECT_TIMEOUT_MS = positiveIntFromEnv(process.env.INSPECT_TIMEOUT_MS, 10_000);
/** Heap cap of the inspection thread; INSPECT_HEAP_MB lowers it on a small host (Render's free plan has 512 MB in all). */
export const MAX_HEAP_MB = positiveIntFromEnv(process.env.INSPECT_HEAP_MB, 256);

export type PdfVerdict = { kind: "ok"; pages: number } | { kind: "encrypted" } | { kind: "corrupt" };

if (!isMainThread && parentPort && (workerData as { job?: string } | null)?.job === "inspect-pdf") {
  const port = parentPort;
  const send = (verdict: PdfVerdict): void => port.postMessage(verdict);
  try {
    const info = await inspectPdf(new Uint8Array(await readFile((workerData as { path: string }).path)));
    send(info.encrypted ? { kind: "encrypted" } : { kind: "ok", pages: info.pages });
  } catch (error) {
    send(error instanceof EncryptedPdfError ? { kind: "encrypted" } : { kind: "corrupt" });
  }
}

/** Page count of the PDF at `path`, or why it is refused. Timeout, out-of-memory and any crash count as corrupt. */
export function inspectPdfFile(path: string, timeoutMs = INSPECT_TIMEOUT_MS): Promise<PdfVerdict> {
  return new Promise((resolve) => {
    const isTs = import.meta.url.endsWith(".ts");
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { job: "inspect-pdf", path },
      resourceLimits: { maxOldGenerationSizeMb: MAX_HEAP_MB },
      ...(isTs && { execArgv: ["--import", "tsx"] }),
    });
    let done = false;
    const finish = (verdict: PdfVerdict): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      void worker.terminate();
      resolve(verdict);
    };
    const timer = setTimeout(() => finish({ kind: "corrupt" }), timeoutMs);
    worker.once("message", (verdict: PdfVerdict) => finish(verdict));
    worker.once("error", () => finish({ kind: "corrupt" }));
    worker.once("exit", () => finish({ kind: "corrupt" }));
  });
}
