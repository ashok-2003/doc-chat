import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AnswerMessage } from "@/components/chat/AnswerMessage";
import { StatusLine } from "@/components/documents/StatusLine";
import { FLAGGED_WARNING, SourcePanel } from "@/components/source/SourcePanel";
import { UsagePanel } from "@/components/usage/UsagePanel";
import { ApiError } from "@/lib/api";
import { loadFailureMessage, retryMessage } from "@/lib/errors";
import { cite, doc, msg } from "./fixtures";

afterEach(() => vi.restoreAllMocks());

function status(d: ReturnType<typeof doc>) {
  render(<StatusLine d={d} />);
  return screen.getByTestId("status-line");
}

describe("StatusLine, one row per status", () => {
  it("queued: grey spinner and the word", () => {
    const el = status(doc("queued"));
    expect(el).toHaveTextContent("Queued");
    expect(el.querySelector("[data-spinner]")).toHaveClass("text-status-neutral");
    expect(el.querySelector("[data-dot]")).toBeNull();
  });

  it("reading: amber spinner, progress and AI-reader count", () => {
    const el = status(doc("reading", { pagesDone: 12, pagesTotal: 40, pagesAiRead: 3 }));
    expect(el).toHaveTextContent("Reading 12 / 40 pages · 3 sent to AI reader");
    expect(el.querySelector("[data-spinner]")).toHaveClass("text-status-amber");
  });

  it("indexing: amber spinner", () => {
    const el = status(doc("indexing"));
    expect(el).toHaveTextContent("Indexing");
    expect(el.querySelector("[data-spinner]")).toHaveClass("text-status-amber");
  });

  it("a finished or waiting status keeps a still dot, no spinner", () => {
    for (const st of ["ready", "failed", "waiting_budget"] as const) {
      const el = status(doc(st));
      expect(el.querySelector("[data-spinner]")).toBeNull();
      expect(el.querySelector("[data-dot]")).not.toBeNull();
      cleanup();
    }
  });

  it("ready: green dot; no reuse line for v1", () => {
    const el = status(doc("ready", { pagesReused: 0, pagesTotal: 40 }));
    expect(el).toHaveTextContent("Ready");
    expect(el).not.toHaveTextContent("Reused");
    expect(el.querySelector("[data-dot]")).toHaveClass("bg-status-green");
  });

  it("ready, v2: reused pages from the previous version", () => {
    const el = status(doc("ready", { pagesReused: 141, pagesTotal: 142 }, { versionNo: 2 }));
    expect(el).toHaveTextContent("Reused 141 of 142 pages from v1");
  });

  it("failed: red dot with the plain reason", () => {
    const el = status(doc("failed", {}, { error: "This PDF is password protected." }));
    expect(el).toHaveTextContent("Failed");
    expect(el).toHaveTextContent("This PDF is password protected.");
    expect(el.querySelector("[data-dot]")).toHaveClass("bg-status-red");
  });

  it("waiting_budget: amber dot and how many pages are searchable", () => {
    const el = status(doc("waiting_budget", { partial: { searchablePages: 180, totalPages: 300 } }));
    expect(el).toHaveTextContent("Waiting for tomorrow's reading budget: 180 of 300 pages searchable");
    expect(el.querySelector("[data-dot]")).toHaveClass("bg-status-amber");
  });

  it("needs_decision: amber dot and word (the prompt itself is tested in NewVersionPrompt.test.tsx)", () => {
    const el = status(doc("needs_decision"));
    expect(el).toHaveTextContent("Needs your decision");
    expect(el.querySelector("[data-dot]")).toBeNull(); // the prompt is the visible state; the word is for screen readers
  });
});

describe("answers and sources", () => {
  it("partial answer: the claims, then what the documents do not cover", () => {
    render(<AnswerMessage m={msg("Q3 revenue was 4.2 Cr.", { status: "partial", missing: "the Q3 profit margin" })} />);
    expect(screen.getByText("Q3 revenue was 4.2 Cr.")).toBeInTheDocument();
    expect(screen.getByText(/Not covered by your documents:/).parentElement).toHaveTextContent(
      "Not covered by your documents: the Q3 profit margin",
    );
  });

  it("flagged source shows the warning in the panel", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          text: "x",
          prefix: "",
          pageStart: 1,
          pageEnd: 1,
          headingPath: [],
          flagged: true,
          mime: "text/plain",
          fileUrl: null,
        }),
      ),
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <SourcePanel citation={cite(2, { flagged: true })} onClose={() => {}} />
      </QueryClientProvider>,
    );
    expect(screen.getByRole("note")).toHaveTextContent(FLAGGED_WARNING);
  });
});

describe("UsagePanel", () => {
  const meter = (used: number, max: number) => ({ used, max });
  const usage = {
    documents: meter(4, 10),
    storageBytes: meter(38 * 1024 * 1024, 100 * 1024 * 1024),
    uploadsThisHour: meter(1, 20),
    aiPagesToday: meter(120, 300),
    chatTokensToday: meter(1000, 200000),
    chatBudgetOpen: true,
    readingBudgetOpen: true,
  };
  const renderPanel = () =>
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <UsagePanel />
      </QueryClientProvider>,
    );

  it("shows the meters and the chat budget state", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify(usage)));
    renderPanel();
    const panel = await screen.findByTestId("usage-panel");
    expect(panel).toHaveTextContent("4 of 10 documents");
    expect(panel).toHaveTextContent("38 of 100 MB");
    expect(panel).toHaveTextContent("120 of 300 AI pages today");
    expect(panel).toHaveTextContent("Chat is available");
  });

  it("says when the chat budget is used up", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ ...usage, chatBudgetOpen: false })));
    renderPanel();
    expect(await screen.findByTestId("usage-panel")).toHaveTextContent("Chat is paused until tomorrow");
  });

  it("hides the panel when the request fails", async () => {
    const f = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 500 }));
    renderPanel();
    await waitFor(() => expect(f).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId("usage-panel")).toBeNull();
  });

  it("hides the panel when the body does not match the schema", async () => {
    const f = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ documents: 3 })));
    renderPanel();
    await waitFor(() => expect(f).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId("usage-panel")).toBeNull();
  });
});

describe("429 toasts", () => {
  it("says how long to wait", () => {
    expect(retryMessage(new ApiError("rate_limited", "Too many requests.", 40))).toBe(
      "Too many requests. Try again in 40 s.",
    );
    expect(retryMessage(new ApiError("internal", "Boom."))).toBe("Boom.");
  });
});

describe("failed initial loads", () => {
  const generic = "We could not load your documents.";
  it("shows the server's rate-limit message with the wait on a 429, once", () => {
    const err = new ApiError("rate_limited", "Too many new visitors from this network. Try again in 40 s.", 40);
    expect(loadFailureMessage(err, generic)).toBe("Too many new visitors from this network. Try again in 40 s.");
  });
  it("keeps the generic message for other failures", () => {
    expect(loadFailureMessage(new ApiError("internal", "Boom."), generic)).toBe(generic);
    expect(loadFailureMessage(new ApiError("network", "offline"), generic)).toBe(generic);
    expect(loadFailureMessage(new Error("x"), generic)).toBe(generic);
  });
});
