"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Document, Page, pdfjs } from "react-pdf";
import type { TextContent } from "pdfjs-dist/types/src/display/api.js";
import "react-pdf/dist/Page/TextLayer.css";
import { matchItems } from "@/lib/highlight";

pdfjs.GlobalWorkerOptions.workerSrc = new URL("pdfjs-dist/build/pdf.worker.min.mjs", import.meta.url).toString();

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** One PDF page with the quote wrapped in <mark>. If the quote is not found in the text layer, shows it above the page. */
export default function PdfPage({ fileUrl, page, quote }: { fileUrl: string; page: number; quote: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(360);
  const [matches, setMatches] = useState<ReturnType<typeof matchItems> | undefined>(undefined);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(Math.max(200, Math.floor(el.clientWidth))));
    ro.observe(el);
    setWidth(Math.max(200, Math.floor(el.clientWidth)));
    return () => ro.disconnect();
  }, []);

  useEffect(() => setMatches(undefined), [fileUrl, page, quote]);

  const onText = useCallback(
    (content: TextContent) => {
      const items = content.items.map((it) => ("str" in it ? it.str : ""));
      setMatches(matchItems(items, quote));
    },
    [quote],
  );

  const render = useCallback(
    ({ str, itemIndex }: { str: string; itemIndex: number }) => {
      const r = matches?.get(itemIndex);
      if (!r) return escapeHtml(str);
      return `${escapeHtml(str.slice(0, r.start))}<mark>${escapeHtml(str.slice(r.start, r.end))}</mark>${escapeHtml(str.slice(r.end))}`;
    },
    [matches],
  );

  return (
    <div ref={box}>
      {(failed || matches === null) && (
        <blockquote className="mb-3 rounded-md border-l-2 border-ai bg-surface p-3 text-sm">{quote}</blockquote>
      )}
      {failed ? (
        <p className="text-sm text-ink-muted">This page could not be shown.</p>
      ) : (
        <Document
          file={fileUrl}
          loading={<p className="text-sm text-ink-muted">Loading page...</p>}
          error={<p className="text-sm text-ink-muted">This page could not be shown.</p>}
          onLoadError={() => setFailed(true)}
        >
          <Page
            pageNumber={page}
            width={width}
            renderAnnotationLayer={false}
            onGetTextSuccess={onText}
            customTextRenderer={render}
          />
        </Document>
      )}
    </div>
  );
}
