"use client";

import { checkFileClientSide } from "@doc-chat/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { useRef } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { ApiError, uploadDocument, type UsageSummary } from "@/lib/api";
import { DOCUMENTS_KEY } from "@/lib/use-documents";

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
  const upload = useMutation({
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
      <Button variant={variant} size="sm" onClick={() => input.current?.click()} disabled={upload.isPending}>
        <Plus /> {label}
      </Button>
    </>
  );
}
