import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ERROR_MESSAGES, type MessageDto, type SseEvent } from "@doc-chat/shared";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Workspace } from "@/components/Workspace";
import { cite, msg } from "./fixtures";

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

// A tiny stand-in for the router: replace() changes the search string and re-renders subscribers.
const nav = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    search: "",
    listeners,
    replace: undefined as unknown as ReturnType<typeof vi.fn>,
    set(url: string) {
      nav.search = url.split("?")[1] ?? "";
      listeners.forEach((l) => l());
    },
  };
});
const replace = vi.fn((url: string) => nav.set(url));
nav.replace = replace;
vi.mock("next/navigation", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useRouter: () => ({ replace: nav.replace }),
    useSearchParams: () =>
      new URLSearchParams(
        useSyncExternalStore(
          (cb) => {
            nav.listeners.add(cb);
            return () => nav.listeners.delete(cb);
          },
          () => nav.search,
          () => nav.search,
        ),
      ),
  };
});

const enc = new TextEncoder();
const frame = (e: SseEvent) => enc.encode(`data: ${JSON.stringify(e)}\n\n`);

let pusher: ((e: SseEvent) => void) | undefined;
let closer: (() => void) | undefined;
const push = (e: SseEvent) => pusher?.(e);
const close = () => closer?.();
let stored: MessageDto[];
let messageFetches: number;

function setupFetch() {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
    if (url === "/api/documents") return json({ documents: [], usage: { documents: 0, bytes: 0 } });
    if (url === "/api/conversations" && method === "POST") return json({ id: "conv-1" });
    if (url.endsWith("/ask")) {
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          pusher = (e) => c.enqueue(frame(e));
          closer = () => c.close();
        },
      });
      return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    }
    if (url.endsWith("/messages")) {
      messageFetches += 1;
      return json({ messages: stored });
    }
    if (url.startsWith("/api/sources/")) {
      return json({
        text: "Upon exit, Customer pays a termination fee of $25,000 within 30 days.",
        prefix: "",
        pageStart: 41,
        pageEnd: 41,
        headingPath: ["Termination"],
        flagged: false,
        mime: "text/plain",
        fileUrl: null,
      });
    }
    return json({ code: "not_found", message: "nope" }, 404);
  });
}

function renderApp() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Workspace />
    </QueryClientProvider>,
  );
}

async function ask(question = "What is the fee?") {
  await userEvent.type(screen.getByLabelText("Your question"), `${question}{Enter}`);
}

const progress = (message: string): SseEvent => ({ type: "progress", stage: "searching", message });
const citationEvent = (n: number): SseEvent => {
  const c = cite(n);
  return { type: "citation", ...c };
};
const claimEvent = (index: number, text: string, citations: number[]): SseEvent => ({
  type: "claim",
  index,
  text,
  citations,
});
const done = (status: "answered" | "insufficient", missing: string | null = null): SseEvent => ({
  type: "done",
  status,
  missing,
  partlySearchable: [],
  messageId: "m-final",
});

beforeEach(() => {
  nav.search = "";
  pusher = undefined;
  closer = undefined;
  stored = [];
  messageFetches = 0;
  replace.mockClear();
  vi.mocked(toast.error).mockReset();
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (q: string) => ({
      matches: true,
      media: q,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  });
  window.HTMLElement.prototype.scrollTo = () => {};
  setupFetch();
});
afterEach(() => vi.restoreAllMocks());

describe("streamed answers", () => {
  it("creates a conversation on the first question and puts ?c=<id> in the URL", async () => {
    renderApp();
    await ask();
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/?c=conv-1", { scroll: false }));
    const urls = vi.mocked(fetch).mock.calls.map((c) => String(c[0]));
    expect(urls.indexOf("/api/conversations")).toBeLessThan(urls.findIndex((u) => u.endsWith("/conv-1/ask")));
    close();
  });

  it("shows progress before the first claim, then each claim as it arrives", async () => {
    renderApp();
    await ask();
    await waitFor(() => expect(pusher).toBeDefined());
    push(progress("Searching 7 documents"));
    expect(await screen.findByText("Searching 7 documents")).toBeInTheDocument();
    push(citationEvent(1));
    push(claimEvent(0, "The fee is $25,000.", [1]));
    expect(await screen.findByText(/The fee is \$25,000\./)).toBeInTheDocument();
    expect(screen.queryByText("Searching 7 documents")).toBeNull();
    expect(screen.getByRole("button", { name: "[1]" })).toBeEnabled();
    push(claimEvent(1, "Notice is 60 days.", []));
    expect(await screen.findByText("Notice is 60 days.")).toBeInTheDocument();
    close();
  });

  it("opens the source panel with the quote when [1] is clicked", async () => {
    renderApp();
    await ask();
    await waitFor(() => expect(pusher).toBeDefined());
    push(citationEvent(1));
    push(claimEvent(0, "The fee is $25,000.", [1]));
    await userEvent.click(await screen.findByRole("button", { name: "[1]" }));
    const panel = await screen.findByTestId("source-panel");
    expect(panel).toBeVisible();
    expect(await screen.findByText("a termination fee of $25,000", { selector: "mark" })).toBeInTheDocument();
    close();
  });

  it("shows a toast with the shared message when an error event arrives", async () => {
    renderApp();
    await ask();
    await waitFor(() => expect(pusher).toBeDefined());
    push({ type: "error", code: "rate_limited", message: ERROR_MESSAGES.rate_limited, retryAfterSeconds: 40 });
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining(ERROR_MESSAGES.rate_limited)));
    close();
  });

  it("shows 'Not in your documents' with what is missing when the answer is insufficient", async () => {
    stored = [
      msg("", { id: "q", role: "user", text: "Parking?", claims: [], citations: [] }),
      msg("", { id: "a", status: "insufficient", claims: [], citations: [], missing: "the parking policy" }),
    ];
    renderApp();
    await ask("Parking?");
    await waitFor(() => expect(pusher).toBeDefined());
    push(progress("Searching"));
    push(done("insufficient", "the parking policy"));
    close();
    expect(await screen.findByText("Not in your documents")).toBeInTheDocument();
    expect(screen.getByText("the parking policy")).toBeInTheDocument();
  });

  it("refetches the messages after done and shows the saved answer", async () => {
    stored = [msg("Saved from the server.")];
    renderApp();
    await ask();
    await waitFor(() => expect(pusher).toBeDefined());
    push(citationEvent(1));
    push(claimEvent(0, "Streamed text.", [1]));
    expect(messageFetches).toBe(0);
    push(done("answered"));
    close();
    expect(await screen.findByText(/Saved from the server\./)).toBeInTheDocument();
    expect(messageFetches).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText(/Streamed text\./)).toBeNull();
  });

  it("aborts the request when the page is closed", async () => {
    let signal: AbortSignal | undefined;
    const original = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (String(input).endsWith("/ask")) signal = init?.signal ?? undefined;
      return original(input, init);
    });
    const view = render(
      <QueryClientProvider client={new QueryClient()}>
        <Workspace />
      </QueryClientProvider>,
    );
    await ask();
    await waitFor(() => expect(signal).toBeDefined());
    view.unmount();
    expect(signal?.aborted).toBe(true);
  });
});
