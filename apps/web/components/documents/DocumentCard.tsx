"use client";

import type { DocumentDto } from "@doc-chat/shared";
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
import { StatusLine } from "./StatusLine";

export function DocumentCard({ d, onDelete }: { d: DocumentDto; onDelete?: (id: string) => void }) {
  const [confirming, setConfirming] = useState(false);
  return (
    <li className="flex gap-2 rounded-lg border bg-canvas p-3">
      <FileText className="mt-0.5 size-4 shrink-0 text-ink-muted" aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium" title={d.title}>
          {d.title}
        </p>
        <div className="mt-0.5">
          <StatusLine d={d} />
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
