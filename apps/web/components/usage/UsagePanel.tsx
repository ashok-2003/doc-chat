"use client";

import { useQuery } from "@tanstack/react-query";
import { getUsage } from "@/lib/api";

const MB = 1024 * 1024;

export const USAGE_KEY = ["usage"] as const;

/** Meters from GET /api/usage. If the request fails or the body is not the expected shape, nothing is shown. */
export function UsagePanel() {
  const { data } = useQuery({ queryKey: USAGE_KEY, queryFn: getUsage, retry: false, refetchInterval: 15_000 });
  if (!data) return null;
  const mb = (n: number) => Math.round(n / MB);
  return (
    <div data-testid="usage-panel" className="border-t px-4 py-3 text-xs text-ink-muted">
      <ul className="flex flex-col gap-0.5">
        <li>
          <span className="num">
            {data.documents.used} of {data.documents.max}
          </span>{" "}
          documents
        </li>
        <li>
          <span className="num">
            {mb(data.storageBytes.used)} of {mb(data.storageBytes.max)}
          </span>{" "}
          MB
        </li>
        <li>
          <span className="num">
            {data.aiPagesToday.used} of {data.aiPagesToday.max}
          </span>{" "}
          AI pages today
        </li>
        <li className="inline-flex items-center gap-1.5 text-ink">
          <span
            aria-hidden
            className={`size-2 shrink-0 rounded-full ${data.chatBudgetOpen ? "bg-status-green" : "bg-status-amber"}`}
          />
          {data.chatBudgetOpen ? "Chat is available" : "Chat is paused until tomorrow"}
        </li>
      </ul>
    </div>
  );
}
