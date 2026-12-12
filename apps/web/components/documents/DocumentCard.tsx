"use client";

import { PROCESSING_STATUSES, type DocumentDto } from "@doc-chat/shared";
import { FileText, MoreHorizontal } from "lucide-react";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { DeleteDialog } from "./DeleteDialog";
import { StatusLine } from "./StatusLine";
import { VersionHistory } from "./VersionHistory";

export function DocumentCard({
  d,
  onDelete,
  onUploadVersion,
  nextVersionNo,
}: {
  d: DocumentDto;
  onDelete?: (id: string) => void;
  /** Uploads a file as the next version of this document. */
  onUploadVersion?: (id: string, file: File) => void;
  /** The version number "Replace" would give a version waiting for that decision. */
  nextVersionNo?: number;
}) {
  const [confirming, setConfirming] = useState(false);
  const [history, setHistory] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const busy = PROCESSING_STATUSES.includes(d.latest.status);
  return (
    <li className="flex gap-2 rounded-lg border bg-canvas p-3">
      <FileText className="mt-0.5 size-4 shrink-0 text-ink-muted" aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium" title={d.title}>
          {d.title}
        </p>
        <div className="mt-0.5">
          <StatusLine d={d} nextVersionNo={nextVersionNo} />
        </div>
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
              {onUploadVersion && (
                <DropdownMenuItem disabled={busy} onSelect={() => input.current?.click()}>
                  Upload new version
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onSelect={() => setHistory(true)}>Version history</DropdownMenuItem>
              <DropdownMenuItem variant="destructive" onSelect={() => setConfirming(true)}>
                Delete
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          {onUploadVersion && (
            <input
              ref={input}
              type="file"
              hidden
              aria-label={`New version of ${d.title}`}
              data-testid="version-input"
              accept=".pdf,.docx,.txt,.md"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) onUploadVersion(d.id, file);
                e.target.value = "";
              }}
            />
          )}
          {history && <VersionHistory documentId={d.id} title={d.title} open onOpenChange={setHistory} />}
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
