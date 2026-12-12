"use client";

import type { DocumentDto } from "@doc-chat/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { decideVersion } from "@/lib/api";
import { DOCUMENTS_KEY } from "@/lib/use-documents";

/**
 * Shown on a just-uploaded document whose pages mostly match another of the user's documents. Nothing has been read
 * or paid for yet: the answer decides whether it becomes the next version of that document or stands alone.
 */
export function NewVersionPrompt({ d, nextVersionNo }: { d: DocumentDto; nextVersionNo?: number }) {
  const similar = d.latest.stats.similarTo;
  return similar ? <Prompt d={d} similar={similar} nextVersionNo={nextVersionNo} /> : null;
}

type Similar = NonNullable<DocumentDto["latest"]["stats"]["similarTo"]>;

function Prompt({ d, similar, nextVersionNo }: { d: DocumentDto; similar: Similar; nextVersionNo?: number }) {
  const client = useQueryClient();
  const decide = useMutation({
    mutationFn: (action: "replace" | "separate") => decideVersion(d.latest.id, action),
    onSuccess: () => client.invalidateQueries({ queryKey: DOCUMENTS_KEY }),
    onError: (err) => {
      toast.error(err.message);
      // A refused answer usually means the list is stale (it was answered elsewhere): show the real state.
      void client.invalidateQueries({ queryKey: DOCUMENTS_KEY });
    },
  });
  const percent = Math.round(similar.match * 100);
  return (
    <div role="group" aria-label="New version?" className="mt-2 rounded-md border border-status-amber bg-surface p-2">
      <p className="text-ink">
        Looks like a new version of <b className="font-medium">{similar.title}</b>{" "}
        <span className="text-ink-muted">
          (<span className="num">{percent}%</span> of pages match).
        </span>
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        <Button size="sm" disabled={decide.isPending} onClick={() => decide.mutate("replace")}>
          Replace as v{nextVersionNo ?? "next"}
        </Button>
        <Button size="sm" variant="outline" disabled={decide.isPending} onClick={() => decide.mutate("separate")}>
          Keep as separate document
        </Button>
      </div>
    </div>
  );
}
