"use client";

import { useQuery } from "@tanstack/react-query";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { listVersions } from "@/lib/api";
import { StatusLine } from "./StatusLine";
import type { DocumentDto, VersionDto } from "@doc-chat/shared";

const date = (iso: string): string => iso.slice(0, 10);

/** Every version of one document, newest first: its file, size, state and what it reused from the one before. */
export function VersionHistory({
  documentId,
  title,
  open,
  onOpenChange,
}: {
  documentId: string;
  title: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { data, isPending, isError, refetch } = useQuery({
    queryKey: ["versions", documentId],
    queryFn: () => listVersions(documentId),
    enabled: open,
  });
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Version history</DialogTitle>
          <DialogDescription>{title}</DialogDescription>
        </DialogHeader>
        {isPending && <p className="text-sm text-ink-muted">Loading versions...</p>}
        {isError && (
          <p className="text-sm">
            We could not load the versions.{" "}
            <button className="text-action underline-offset-4 hover:underline" onClick={() => refetch()}>
              Try again
            </button>
          </p>
        )}
        {data && (
          <ol aria-label="Versions, newest first" className="flex max-h-[60vh] flex-col gap-2 overflow-y-auto">
            {data.map((v) => (
              <VersionRow key={v.id} v={v} />
            ))}
          </ol>
        )}
      </DialogContent>
    </Dialog>
  );
}

function VersionRow({ v }: { v: VersionDto }) {
  // StatusLine reads a document's latest version: a one-version view of this one.
  const view: DocumentDto = {
    id: v.id,
    title: v.fileName,
    createdAt: v.createdAt,
    active: null,
    latest: v,
    versionCount: 1,
  };
  return (
    <li className="rounded-md border p-2 text-sm">
      <p className="truncate font-medium" title={v.fileName}>
        {v.fileName}
      </p>
      <StatusLine d={view} />
      <p className="mt-1 text-xs text-ink-muted">
        <span className="num">{date(v.createdAt)}</span>
      </p>
    </li>
  );
}
