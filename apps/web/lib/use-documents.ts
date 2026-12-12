"use client";

import { PROCESSING_STATUSES, type DocumentDto } from "@doc-chat/shared";
import { useQuery } from "@tanstack/react-query";
import { listDocuments } from "./api";

export const DOCUMENTS_KEY = ["documents"] as const;
export const POLL_MS = 2_000;

export function anyProcessing(documents: DocumentDto[] | undefined): boolean {
  // A version waiting for the user's decision changes only when they answer, so it is not polled for.
  return !!documents?.some(
    (d) => PROCESSING_STATUSES.includes(d.latest.status) && d.latest.status !== "needs_decision",
  );
}

/** Documents and usage; polls every 2 s while any latest version is still being processed. */
export function useDocuments() {
  return useQuery({
    queryKey: DOCUMENTS_KEY,
    queryFn: listDocuments,
    refetchInterval: (q) => (anyProcessing(q.state.data?.documents) ? POLL_MS : false),
  });
}
