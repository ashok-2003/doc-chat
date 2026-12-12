"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Document, Page, pdfjs } from "react-pdf";
import type { TextContent } from "pdfjs-dist/types/src/display/api.js";
import "react-pdf/dist/Page/TextLayer.css";
import { highlightHtml, matchItems } from "@/lib/highlight";

pdfjs.GlobalWorkerOptions.workerSrc = new URL("pdfjs-dist/build/pdf.worker.min.mjs", import.meta.url).toString();

/** One PDF page with the quote wrapped in <mark>. If the quote is not found in the text layer, shows it above the page. */
export default function PdfPage({ fileUrl, page, quote }: { fileUrl: string; page: number; quote: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(360);
  const [items, setItems] = useState<string[] | undefined>(undefined);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(Math.max(200, Math.floor(el.clientWidth))));
    ro.observe(el);
    setWidth(Math.max(200, Math.floor(el.clientWidth)));
    return () => ro.disconnect();
  }, []);

  // react-pdf reports a page's text once; the match is derived so it follows the quote when only the quote changes.
  const matches = useMemo(() => (items ? matchItems(items, quote) : undefined), [items, quote]);

  const onText = useCallback((content: TextContent) => {
    setItems(content.items.map((it) => ("str" in it ? it.str : "")));
  }, []);

  const render = useCallback(
    ({ str, itemIndex }: { str: string; itemIndex: number }) => highlightHtml(str, matches?.get(itemIndex)),
    [matches],
  );

  const scrollToMark = useCallback(() => {
    box.current?.querySelector("mark")?.scrollIntoView?.({ block: "center", behavior: "auto" });
  }, []);

  return (
    <div ref={box} className="pdf-text">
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
            onRenderTextLayerSuccess={scrollToMark}
          />
        </Document>
      )}
    </div>
  );
}
