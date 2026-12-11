"use client";

import type { DocumentDto, VersionStatus } from "@doc-chat/shared";
import { FileText, MoreHorizontal } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { DeleteDialog } from "./DeleteDialog";

const STATUS: Record<VersionStatus, { word: string; dot: string }> = {
  queued: { word: "Queued", dot: "bg-status-amber" },
  reading: { word: "Reading", dot: "bg-status-amber" },
  indexing: { word: "Indexing", dot: "bg-status-amber" },
  ready: { word: "Ready", dot: "bg-status-green" },
  failed: { word: "Failed", dot: "bg-status-red" },
  waiting_budget: { word: "Waiting", dot: "bg-status-amber" },
  needs_decision: { word: "Needs your decision", dot: "bg-status-amber" },
  superseded: { word: "Replaced", dot: "bg-status-neutral" },
};

export function DocumentCard({ d, onDelete }: { d: DocumentDto; onDelete?: (id: string) => void }) {
  const [confirming, setConfirming] = useState(false);
  const v = d.latest;
  const s = STATUS[v.status];
  const { pagesDone, pagesTotal, pagesAiRead, pagesReused } = v.stats;
  const showProgress = (v.status === "reading" || v.status === "indexing") && pagesTotal !== undefined;

  return (
    <li className="flex gap-2 rounded-lg border bg-canvas p-3">
      <FileText className="mt-0.5 size-4 shrink-0 text-ink-muted" aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium" title={d.title}>
          {d.title}
        </p>
        <p className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-ink-muted">
          <span className="num">v{v.versionNo}</span>
          <span className="inline-flex items-center gap-1.5 text-ink">
            <span className={`size-2 rounded-full ${s.dot}`} aria-hidden />
            <span>{s.word}</span>
          </span>
          {v.status === "ready" && v.pages !== null && <span className="num">{v.pages} pp</span>}
        </p>
        {showProgress && (
          <p className="mt-1 text-xs text-ink-muted">
            reading{" "}
            <span className="num">
              {pagesDone ?? 0} / {pagesTotal}
            </span>{" "}
            pages
            {pagesAiRead ? (
              <>
                {" "}
                · <span className="num">{pagesAiRead}</span> sent to the AI reader
              </>
            ) : null}
          </p>
        )}
        {v.status === "ready" && pagesReused ? (
          <p className="mt-1 text-xs text-ink-muted">
            reused <span className="num">{pagesReused}</span> pages from an earlier version
          </p>
        ) : null}
        {v.status === "failed" && v.error && <p className="mt-1 text-xs text-ink">{v.error}</p>}
      </div>
      {onDelete && (
        <>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon" className="size-7" aria-label="More actions">
                <MoreHorizontal />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem variant="destructive" onSelect={() => setConfirming(true)}>
                Delete
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <DeleteDialog
            open={confirming}
            onOpenChange={setConfirming}
            title={d.title}
            onConfirm={() => onDelete(d.id)}
          />
        </>
      )}
    </li>
  );
}
