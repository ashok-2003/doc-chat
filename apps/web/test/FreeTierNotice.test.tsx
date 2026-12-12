// The free-tier notice: shown near the upload area when /api/usage says aiTier "free", calm (no red), and made to wrap
// at 360 px instead of scrolling sideways.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { FREE_TIER_NOTICE } from "@doc-chat/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DocumentsPane } from "@/components/documents/DocumentsPane";
import { FreeTierNotice } from "@/components/usage/FreeTierNotice";
import { ApiError } from "@/lib/api";
import { eventErrorMessage, retryMessage } from "@/lib/errors";
import { doc } from "./fixtures";

const meter = (used: number, max: number) => ({ used, max });
const usage = (aiTier?: "free" | "paid") => ({
  documents: meter(0, 10),
  storageBytes: meter(0, 100 * 1024 * 1024),
  uploadsThisHour: meter(0, 20),
  aiPagesToday: meter(0, 300),
  chatTokensToday: meter(0, 200000),
  chatBudgetOpen: true,
  readingBudgetOpen: true,
  ...(aiTier ? { aiTier } : {}),
});

/** Answers /api/usage with `aiTier` and /api/documents with `documents`. */
function serve(aiTier: "free" | "paid" | undefined, documents: unknown[] = []) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    if (url.startsWith("/api/usage")) return new Response(JSON.stringify(usage(aiTier)));
    if (url.startsWith("/api/documents"))
      return new Response(JSON.stringify({ documents, usage: { documents: documents.length, bytes: 0 } }));
    return new Response("{}", { status: 404 });
  });
}
const wrap = (ui: React.ReactNode) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      {ui}
    </QueryClientProvider>,
  );

afterEach(() => vi.restoreAllMocks());

describe("FreeTierNotice", () => {
  it("shows the notice, word for word, in free mode", async () => {
    serve("free");
    wrap(<FreeTierNotice />);
    const note = await screen.findByTestId("free-tier-notice");
    expect(note).toHaveTextContent(
      "This demo runs on a free AI tier: Google may use uploaded content to improve its products. Please don't upload private documents.",
    );
    expect(note.textContent).toContain(FREE_TIER_NOTICE);
    expect(note).toHaveAttribute("role", "note");
  });

  it("shows nothing in paid mode, when the server does not say, or when usage cannot be loaded", async () => {
    for (const tier of ["paid", undefined] as const) {
      const f = serve(tier);
      const { unmount } = wrap(<FreeTierNotice />);
      await waitFor(() => expect(f).toHaveBeenCalled());
      await new Promise((r) => setTimeout(r, 20));
      expect(screen.queryByTestId("free-tier-notice")).toBeNull();
      unmount();
      vi.restoreAllMocks();
    }
    const failing = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 500 }));
    wrap(<FreeTierNotice />);
    await waitFor(() => expect(failing).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId("free-tier-notice")).toBeNull();
  });

  it("is calm and fits 360 px: design tokens only, no red, wraps instead of overflowing", async () => {
    serve("free");
    wrap(<FreeTierNotice />);
    const note = await screen.findByTestId("free-tier-notice");
    const classes = note.className;
    expect(classes).not.toMatch(/red|amber|destructive|animate-/); // red is only ever a dot plus a word
    expect(classes).toMatch(/bg-surface/);
    expect(classes).toMatch(/text-ink-muted/);
    expect(classes).toMatch(/border/);
    expect(classes).toMatch(/break-words/);
    expect(classes).not.toMatch(/whitespace-nowrap|\bw-\[|min-w-\[|overflow-x/); // no fixed width, no forced single line
  });

  it("sits in the documents pane next to the upload button, with no documents and with some", async () => {
    serve("free");
    const { unmount } = wrap(<DocumentsPane />);
    expect(await screen.findByTestId("free-tier-notice")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /upload a document/i })).toBeInTheDocument();
    unmount();

    serve("free", [doc("ready")]);
    wrap(<DocumentsPane />);
    expect(await screen.findByTestId("free-tier-notice")).toBeInTheDocument();
    expect(screen.getAllByTestId("free-tier-notice")).toHaveLength(1);
  });

  it("the documents pane shows no notice in paid mode", async () => {
    const f = serve("paid");
    wrap(<DocumentsPane />);
    await waitFor(() => expect(f).toHaveBeenCalledWith("/api/usage", expect.anything()));
    await screen.findByTestId("usage-panel");
    expect(screen.queryByTestId("free-tier-notice")).toBeNull();
  });
});

describe("ai_busy messages", () => {
  const busy = "The free AI quota for this demo is used up for now. Try again tomorrow.";

  it("say when to come back once: no 'Try again in 7200 s' after 'Try again tomorrow'", () => {
    expect(retryMessage(new ApiError("ai_busy", busy, 7200))).toBe(busy);
    expect(eventErrorMessage({ type: "error", code: "ai_busy", message: busy, retryAfterSeconds: 7200 })).toBe(busy);
  });

  it("other errors keep their wait", () => {
    expect(
      eventErrorMessage({ type: "error", code: "rate_limited", message: "Slow down.", retryAfterSeconds: 12 }),
    ).toBe("Slow down. Try again in 12 s.");
    expect(eventErrorMessage({ type: "error", code: "internal", message: "Boom." })).toBe("Boom.");
  });
});
