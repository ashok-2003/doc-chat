"use client";

import { LIMITS, checkFileClientSide } from "@doc-chat/shared";
import { useMutation, useMutationState, useQueryClient } from "@tanstack/react-query";
import type { DocumentDto } from "@doc-chat/shared";
import { toast } from "sonner";
import { deleteDocument, uploadVersion } from "@/lib/api";
import { loadFailureMessage, retryMessage } from "@/lib/errors";
import { DOCUMENTS_KEY, useDocuments } from "@/lib/use-documents";
import { DocumentCard } from "./DocumentCard";
import { FreeTierNotice } from "@/components/usage/FreeTierNotice";
import { UsagePanel } from "@/components/usage/UsagePanel";
import { PendingUploads, UploadButton, usePendingUploads } from "./UploadButton";

const VERSION_UPLOAD_KEY = ["upload-version"] as const;

export function DocumentsPane() {
  const { data, isPending, isError, error, refetch } = useDocuments();
  const client = useQueryClient();
  const remove = useMutation({
    mutationFn: deleteDocument,
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: DOCUMENTS_KEY });
      // Answers that used the document are replaced on the server; refetch every message list.
      await client.invalidateQueries({ queryKey: ["messages"] });
    },
    onError: (err) => toast.error(retryMessage(err)),
  });

  const addVersion = useMutation({
    mutationKey: VERSION_UPLOAD_KEY,
    mutationFn: ({ id, file }: { id: string; file: File }) => uploadVersion(id, file),
    onSuccess: () => client.invalidateQueries({ queryKey: DOCUMENTS_KEY }),
    onError: (err) => toast.error(retryMessage(err)),
  });
  /** A new version adds no document, so only the file type, size and storage are checked here. */
  function onUploadVersion(id: string, file: File) {
    const check = checkFileClientSide(file, { documents: 0, bytes: data?.usage.bytes ?? 0 });
    if (!check.ok) toast.error(check.message);
    else addVersion.mutate({ id, file });
  }

  const uploading = usePendingUploads().length > 0;
  const versionUploads = useMutationState({
    filters: { mutationKey: VERSION_UPLOAD_KEY, status: "pending" },
    select: (m) => (m.state.variables as { id: string }).id,
  });

  const usage = data?.usage ?? { documents: 0, bytes: 0 };
  const empty = data && data.documents.length === 0 && !uploading;

  return (
    <section aria-label="Your documents" className="flex h-full min-h-0 flex-col">
      <header className="flex items-center justify-between gap-2 px-4 pt-4 pb-3">
        <h2 className="text-base font-semibold">
          Your documents{" "}
          <span className="num text-xs font-normal whitespace-nowrap text-ink-muted">
            {usage.documents} / {LIMITS.user.maxDocuments}
          </span>
        </h2>
        {!empty && <UploadButton usage={usage} />}
      </header>

      <div className="px-4 pb-3 empty:hidden">
        <FreeTierNotice />
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-4">
        {isPending && <p className="text-sm text-ink-muted">Loading your documents...</p>}
        {isError && (
          <p className="text-sm">
            {loadFailureMessage(error, "We could not load your documents.")}{" "}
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
        {data && (data.documents.length > 0 || uploading) && (
          <ul className="flex flex-col gap-2">
            <PendingUploads />
            {data.documents.map((d) => (
              <DocumentCard
                key={d.id}
                d={d}
                onDelete={(id) => remove.mutate(id)}
                onUploadVersion={onUploadVersion}
                nextVersionNo={nextVersionNo(data.documents, d)}
                uploadingVersion={versionUploads.includes(d.id)}
              />
            ))}
          </ul>
        )}
      </div>

      <UsagePanel />
    </section>
  );
}

/** The version number "Replace" would give: one past the versions of the document this one resembles. */
function nextVersionNo(documents: DocumentDto[], d: DocumentDto): number | undefined {
  const target = d.latest.stats.similarTo?.documentId;
  const found = documents.find((x) => x.id === target);
  return found ? found.versionCount + 1 : undefined;
}
