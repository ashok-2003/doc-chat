"use client";

import type { DocumentDto } from "@doc-chat/shared";
import { ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

/** The ready documents (a version is active); only these can be asked about. */
export const readyDocuments = (documents: DocumentDto[] | undefined): DocumentDto[] =>
  (documents ?? []).filter((d) => d.active !== null);

function summary(selected: DocumentDto[]): string {
  if (selected.length === 0) return "All documents";
  if (selected.length === 1) return selected[0]!.title;
  return `${selected.length} documents`;
}

/** "Ask about: All documents ▾": a multi-select of ready documents. Nothing selected means all of them. */
export function DocumentFilter({
  documents,
  selected,
  onChange,
}: {
  documents: DocumentDto[];
  selected: string[];
  onChange: (ids: string[]) => void;
}) {
  if (documents.length === 0) return null;
  const chosen = documents.filter((d) => selected.includes(d.id));
  return (
    <div className="flex items-center gap-1 px-3 pt-2 text-xs text-ink-muted">
      <span>Ask about:</span>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button type="button" variant="ghost" size="sm" className="h-7 max-w-56 px-2 text-xs text-ink">
            <span className="truncate">{summary(chosen)}</span> <ChevronDown />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="max-h-72 w-72 overflow-y-auto">
          {documents.map((d) => (
            <DropdownMenuCheckboxItem
              key={d.id}
              checked={selected.includes(d.id)}
              onSelect={(e) => e.preventDefault()}
              onCheckedChange={(on) => onChange(on ? [...selected, d.id] : selected.filter((id) => id !== d.id))}
            >
              <span className="truncate">{d.title}</span>
            </DropdownMenuCheckboxItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
