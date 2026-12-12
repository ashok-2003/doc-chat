"use client";

import type { CitationDto } from "@doc-chat/shared";
import { useQuery } from "@tanstack/react-query";
import { TriangleAlert, X } from "lucide-react";
import dynamic from "next/dynamic";
import { Button } from "@/components/ui/button";
import { getSource } from "@/lib/api";
import { splitByQuote } from "@/lib/highlight";

// react-pdf touches browser APIs; load it on the client only.
const PdfPage = dynamic(() => import("./PdfPage"), {
  ssr: false,
  loading: () => <p className="text-sm text-ink-muted">Loading page...</p>,
});

export const FLAGGED_WARNING = "This passage contains instruction-like text. It was treated as content only.";

function pages(start: number | null, end: number | null): string | null {
  if (start === null) return null;
  return end !== null && end !== start ? `pp. ${start}–${end}` : `p. ${start}`;
}

export function SourcePanel({ citation, onClose }: { citation: CitationDto; onClose: () => void }) {
  const source = useQuery({
    queryKey: ["source", citation.versionId, citation.contentHash],
    queryFn: () => getSource(citation),
  });
  const data = source.data;
  const pageLabel = pages(data?.pageStart ?? citation.pageStart, data?.pageEnd ?? citation.pageEnd);
  const headings = data?.headingPath ?? citation.headingPath;
  const flagged = data?.flagged ?? citation.flagged;
  const isPdf = data?.mime === "application/pdf";

  return (
    <section data-testid="source-panel" aria-label="Source" className="flex h-full min-h-0 flex-col">
      <header className="flex items-start justify-between gap-2 border-b px-4 py-3">
        <div className="min-w-0">
          <p className="text-sm font-medium">
            <span className="num text-ai">[{citation.n}]</span> <span className="break-words">{citation.title}</span>
          </p>
          <p className="mt-0.5 flex flex-wrap gap-x-2 text-xs text-ink-muted">
            {pageLabel && <span className="num">{pageLabel}</span>}
            {headings.length > 0 && <span>{headings.join(" › ")}</span>}
          </p>
        </div>
        <Button variant="ghost" size="icon" className="size-7" onClick={onClose} aria-label="Close source">
          <X />
        </Button>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {flagged && (
          <p
            role="note"
            className="mb-3 flex items-start gap-2 rounded-md border border-status-amber bg-surface p-3 text-sm"
          >
            <TriangleAlert className="mt-0.5 size-4 shrink-0 text-status-amber" aria-hidden />
            <span>{FLAGGED_WARNING}</span>
          </p>
        )}
        {source.isPending && <p className="text-sm text-ink-muted">Loading the source...</p>}
        {source.isError && <p className="text-sm">{source.error.message}</p>}
        {data && isPdf && data.fileUrl && (
          <PdfPage
            key={`${citation.versionId}:${citation.contentHash}`}
            fileUrl={data.fileUrl}
            page={data.pageStart ?? citation.pageStart ?? 1}
            quote={citation.quote}
          />
        )}
        {data && isPdf && !data.fileUrl && (
          <>
            <blockquote className="rounded-md border-l-2 border-ai bg-surface p-3 text-sm">{citation.quote}</blockquote>
            <p className="mt-2 text-xs text-ink-muted">The original page is not available.</p>
          </>
        )}
        {data && !isPdf && <TextSource text={data.text} quote={citation.quote} />}
      </div>
    </section>
  );
}

function TextSource({ text, quote }: { text: string; quote: string }) {
  const parts = splitByQuote(text, quote);
  return (
    <>
      {!parts && (
        <blockquote className="mb-3 rounded-md border-l-2 border-ai bg-surface p-3 text-sm">{quote}</blockquote>
      )}
      <p className="text-sm leading-6 whitespace-pre-wrap">
        {parts ? (
          <>
            {parts[0]}
            <mark>{parts[1]}</mark>
            {parts[2]}
          </>
        ) : (
          text
        )}
      </p>
    </>
  );
}
