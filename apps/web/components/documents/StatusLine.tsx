import type { DocumentDto, VersionStatus } from "@doc-chat/shared";
import { Spinner } from "@/components/ui/spinner";
import { NewVersionPrompt } from "./NewVersionPrompt";

const DOT: Record<VersionStatus, string> = {
  queued: "bg-status-neutral",
  reading: "bg-status-amber",
  indexing: "bg-status-amber",
  ready: "bg-status-green",
  failed: "bg-status-red",
  waiting_budget: "bg-status-amber",
  needs_decision: "bg-status-amber",
  superseded: "bg-status-neutral",
};

/** Statuses the server is working on right now: these spin. Waiting and finished ones keep a still dot. */
const WORKING: Partial<Record<VersionStatus, string>> = {
  queued: "text-status-neutral",
  reading: "text-status-amber",
  indexing: "text-status-amber",
};

const WORD: Record<VersionStatus, string> = {
  queued: "Queued",
  reading: "Reading",
  indexing: "Indexing",
  ready: "Ready",
  failed: "Failed",
  waiting_budget: "Waiting for tomorrow's reading budget",
  needs_decision: "Needs your decision",
  superseded: "Replaced",
};

function N({ children }: { children: React.ReactNode }) {
  return <span className="num">{children}</span>;
}

/** A status dot (a spinner while the server works), always with its word, plus the detail for that status (a new version waiting for an answer asks for it here). Colour never carries the meaning alone. */
export function StatusLine({ d, nextVersionNo }: { d: DocumentDto; nextVersionNo?: number }) {
  const v = d.latest;
  const { pagesDone, pagesTotal, pagesAiRead, pagesReused, partial } = v.stats;
  return (
    <div data-testid="status-line" className="text-xs text-ink-muted">
      <p className="flex flex-wrap items-center gap-x-2">
        <span className="num">v{v.versionNo}</span>
        {v.status === "needs_decision" ? (
          <span className="sr-only">{WORD[v.status]}</span>
        ) : (
          <span className="inline-flex items-center gap-1.5 text-ink">
            {WORKING[v.status] ? (
              <Spinner className={`size-3 ${WORKING[v.status]}`} />
            ) : (
              <span data-dot className={`size-2 shrink-0 rounded-full ${DOT[v.status]}`} aria-hidden />
            )}
            <span>
              {WORD[v.status]}
              {v.status === "reading" && pagesTotal !== undefined && (
                <>
                  {" "}
                  <N>
                    {pagesDone ?? 0} / {pagesTotal}
                  </N>{" "}
                  pages
                  {pagesAiRead ? (
                    <>
                      {" "}
                      · <N>{pagesAiRead}</N> sent to AI reader
                    </>
                  ) : null}
                </>
              )}
              {v.status === "waiting_budget" && partial && (
                <>
                  : <N>{partial.searchablePages}</N> of <N>{partial.totalPages}</N> pages searchable
                </>
              )}
            </span>
          </span>
        )}
        {v.status === "ready" && v.pages !== null && <span className="num">{v.pages} pp</span>}
      </p>
      {v.status === "needs_decision" && <NewVersionPrompt d={d} nextVersionNo={nextVersionNo} />}
      {v.status === "ready" && v.versionNo > 1 && pagesReused !== undefined ? (
        <p className="mt-1">
          Reused <N>{pagesReused}</N> of <N>{pagesTotal ?? v.pages ?? pagesReused}</N> pages from v{v.versionNo - 1}
        </p>
      ) : null}
      {v.status === "failed" && v.error && <p className="mt-1 text-ink">{v.error}</p>}
    </div>
  );
}
