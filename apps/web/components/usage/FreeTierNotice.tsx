"use client";

import { FREE_TIER_NOTICE } from "@doc-chat/shared";
import { useQuery } from "@tanstack/react-query";
import { Info } from "lucide-react";
import { getUsage } from "@/lib/api";
import { USAGE_KEY } from "./UsagePanel";

/**
 * A calm, persistent line near the upload area while the app runs on Google's free AI tier (GET /api/usage says
 * `aiTier: "free"`; the web already loads and polls that endpoint, so no new request is added). Nothing when the tier is
 * paid or usage cannot be loaded. It wraps (`break-words`, no fixed width) so it fits 360 px.
 */
export function FreeTierNotice() {
  const { data } = useQuery({ queryKey: USAGE_KEY, queryFn: getUsage, retry: false, refetchInterval: 15_000 });
  if (data?.aiTier !== "free") return null;
  return (
    <p
      role="note"
      data-testid="free-tier-notice"
      className="flex items-start gap-2 rounded-md border bg-surface px-3 py-2 text-xs leading-5 break-words text-ink-muted"
    >
      <Info aria-hidden className="mt-0.5 size-3.5 shrink-0" />
      <span className="min-w-0">{FREE_TIER_NOTICE}</span>
    </p>
  );
}
