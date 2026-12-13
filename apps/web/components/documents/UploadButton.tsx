"use client";

import { checkFileClientSide } from "@doc-chat/shared";
import { useMutation, useMutationState, useQueryClient } from "@tanstack/react-query";
import { FileText, Plus } from "lucide-react";
import { useRef } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { ApiError, uploadDocument, type UsageSummary } from "@/lib/api";
import { DOCUMENTS_KEY } from "@/lib/use-documents";

/** Every upload shares this key, so the list can show each file while its request is in flight. */
export const UPLOAD_KEY = ["upload"] as const;

/** The names of the files being uploaded right now, oldest first. */
export function usePendingUploads(): string[] {
  return useMutationState({
    filters: { mutationKey: UPLOAD_KEY, status: "pending" },
    select: (m) => (m.state.variables as File).name,
  });
}

/**
 * One card per file still on its way: the server checks a file before it answers (about 25 s for a large PDF on the
 * free server), and the document's own card appears only then.
 */
export function PendingUploads() {
  return usePendingUploads().map((name, i) => (
    <li key={`${i}-${name}`} role="status" className="flex gap-2 rounded-lg border bg-canvas p-3">
      <FileText className="mt-0.5 size-4 shrink-0 text-ink-muted" aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium" title={name}>
          {name}
        </p>
        <p className="mt-0.5 flex items-center gap-1.5 text-xs text-ink">
          <Spinner className="size-3 text-action" />
          Uploading and checking the file...
        </p>
      </div>
    </li>
  ));
}

export function UploadButton({
  usage,
  label = "Upload",
  variant = "outline",
}: {
  usage: UsageSummary;
  label?: string;
  variant?: "default" | "outline";
}) {
  const input = useRef<HTMLInputElement>(null);
  const client = useQueryClient();
  // Any upload in flight, from either button: a mutation's own isPending tracks only its latest call.
  const uploading = usePendingUploads().length > 0;
  const upload = useMutation({
    mutationKey: UPLOAD_KEY,
    mutationFn: uploadDocument,
    onSuccess: () => client.invalidateQueries({ queryKey: DOCUMENTS_KEY }),
    onError: (err) => {
      const wait = err instanceof ApiError && err.retryAfterSeconds ? ` Try again in ${err.retryAfterSeconds} s.` : "";
      toast.error(`${err.message}${wait}`);
    },
  });

  function onChange(files: FileList | null) {
    let documents = usage.documents;
    let bytes = usage.bytes;
    for (const file of Array.from(files ?? [])) {
      const check = checkFileClientSide(file, { documents, bytes });
      if (!check.ok) {
        toast.error(check.message);
        continue;
      }
      documents += 1;
      bytes += file.size;
      upload.mutate(file);
    }
    if (input.current) input.current.value = "";
  }

  return (
    <>
      <input
        ref={input}
        type="file"
        multiple
        hidden
        data-testid="file-input"
        accept=".pdf,.docx,.txt,.md"
        onChange={(e) => onChange(e.target.files)}
      />
      <Button variant={variant} size="sm" onClick={() => input.current?.click()} disabled={uploading}>
        {uploading ? (
          <>
            <Spinner /> Uploading...
          </>
        ) : (
          <>
            <Plus /> {label}
          </>
        )}
      </Button>
    </>
  );
}
