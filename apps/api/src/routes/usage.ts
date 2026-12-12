import { usageCounts, withUser } from "@doc-chat/db";
import { LIMITS, type UsageDto } from "@doc-chat/shared";
import type { Logger } from "pino";
import { Router, type RequestHandler } from "express";
import type { AppDeps } from "../deps.js";
import { uploadsKey } from "../limits/middleware.js";
import { HOUR, windowUsed } from "../limits/sliding-window.js";

/** GET /api/usage: what the caller has used against each limit, for the meters in the web app. */
export function usageRouter(deps: AppDeps, requireUser: RequestHandler, log: Logger): Router {
  return Router().get("/", requireUser, async (req, res) => {
    const [counts, spend, uploads] = await Promise.all([
      withUser(deps.pool, req.userId, usageCounts),
      deps.spend.status(req.userId),
      windowUsed(deps.redis, uploadsKey(req.userId), HOUR).catch((error: unknown) => {
        // The meter is informational: show 0 rather than fail the page, but say why.
        const e = error as { code?: unknown } | null;
        log.error({ errCode: typeof e?.code === "string" ? e.code : undefined }, "usage: upload count unavailable");
        return 0;
      }),
    ]);
    const body: UsageDto = {
      documents: { used: counts.documents, max: LIMITS.user.maxDocuments },
      storageBytes: { used: counts.bytes, max: LIMITS.user.maxTotalBytes },
      uploadsThisHour: { used: uploads, max: LIMITS.user.uploadsPerHour },
      aiPagesToday: { used: spend.aiPagesUsed, max: LIMITS.user.aiPagesPerDay },
      chatTokensToday: { used: spend.chatTokensUsed, max: LIMITS.user.chatTokensPerDay },
      chatBudgetOpen: spend.chatOpen,
      readingBudgetOpen: spend.readingOpen,
      aiTier: deps.config.GEMINI_TIER,
    };
    res.json(body);
  });
}
