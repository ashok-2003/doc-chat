"use client";

import { LIMITS } from "@doc-chat/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { deleteDocument } from "@/lib/api";
import { DOCUMENTS_KEY, useDocuments } from "@/lib/use-documents";
import { DocumentCard } from "./DocumentCard";
import { UploadButton } from "./UploadButton";

const MB = 1024 * 1024;

export function DocumentsPane() {
  const { data, isPending, isError, refetch } = useDocuments();
  const client = useQueryClient();
  const remove = useMutation({
    mutationFn: deleteDocument,
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: DOCUMENTS_KEY });
      // Answers that used the document are replaced on the server; refetch every message list.
      await client.invalidateQueries({ queryKey: ["messages"] });
    },
    onError: (err) => toast.error(err.message),
  });

  const usage = data?.usage ?? { documents: 0, bytes: 0 };
  const empty = data && data.documents.length === 0;

  return (
    <section aria-label="Your documents" className="flex h-full min-h-0 flex-col">
      <header className="flex items-center justify-between gap-2 px-4 pt-4 pb-3">
        <h2 className="text-base font-semibold">
          Your documents{" "}
          <span className="num text-xs font-normal text-ink-muted">
            {usage.documents} / {LIMITS.user.maxDocuments}
          </span>
        </h2>
        {!empty && <UploadButton usage={usage} />}
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-4">
        {isPending && <p className="text-sm text-ink-muted">Loading your documents...</p>}
        {isError && (
          <p className="text-sm">
            We could not load your documents.{" "}
            <button className="text-action underline-offset-4 hover:underline" onClick={() => refetch()}>
              Try again
            </button>
          </p>
        )}
        {empty && (
          <div className="mt-6 flex flex-col items-start gap-3">
            <p className="text-sm">
              Upload contracts, policies or reports, then ask questions in plain English or Hindi.
            </p>
            <p className="text-sm text-ink-muted">Every answer shows the exact sentence it came from.</p>
            <UploadButton usage={usage} label="Upload a document" variant="default" />
          </div>
        )}
        {data && data.documents.length > 0 && (
          <ul className="flex flex-col gap-2">
            {data.documents.map((d) => (
              <DocumentCard key={d.id} d={d} onDelete={(id) => remove.mutate(id)} />
            ))}
          </ul>
        )}
      </div>

      {data && (
        <footer className="border-t px-4 py-3 text-xs text-ink-muted">
          <span className="num">
            {usage.documents} / {LIMITS.user.maxDocuments}
          </span>{" "}
          documents ·{" "}
          <span className="num">
            {Math.round(usage.bytes / MB)} / {LIMITS.user.maxTotalBytes / MB}
          </span>{" "}
          MB
        </footer>
      )}
    </section>
  );
}
