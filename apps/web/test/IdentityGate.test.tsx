import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Workspace } from "@/components/Workspace";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(""),
}));

let releaseMe: (() => void) | undefined;
let urls: string[];

beforeEach(() => {
  urls = [];
  releaseMe = undefined;
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (q: string) => ({ matches: true, media: q, addEventListener: () => {}, removeEventListener: () => {} }),
  });
  window.HTMLElement.prototype.scrollTo = () => {};
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    urls.push(url);
    if (url === "/api/me") {
      await new Promise<void>((resolve) => (releaseMe = resolve));
      return new Response(JSON.stringify({ userId: "user-1" }));
    }
    if (url === "/api/documents")
      return new Response(JSON.stringify({ documents: [], usage: { documents: 0, bytes: 0 } }));
    if (url === "/api/conversations") return new Response(JSON.stringify({ conversations: [] }));
    return new Response(JSON.stringify({}), { status: 404 });
  });
});
afterEach(() => vi.restoreAllMocks());

function renderApp() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Workspace />
    </QueryClientProvider>,
  );
}

describe("first visit", () => {
  it("asks /api/me first and starts every other query only after it has answered", async () => {
    renderApp();
    await waitFor(() => expect(releaseMe).toBeDefined());
    await new Promise((r) => setTimeout(r, 50));
    expect(urls).toEqual(["/api/me"]);

    releaseMe!();
    await screen.findByLabelText("Your question");
    await waitFor(() => expect(urls).toContain("/api/documents"));
    expect(urls[0]).toBe("/api/me");
    expect(urls.filter((u) => u === "/api/me")).toHaveLength(1);
  });

  it("shows a retry instead of the app when /api/me fails, and sends nothing else", async () => {
    vi.mocked(fetch).mockImplementation(async (input) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ code: "internal", message: "Boom." }), { status: 500 });
    });
    renderApp();
    expect(await screen.findByRole("button", { name: "Try again" })).toBeInTheDocument();
    expect(urls).toEqual(["/api/me"]);
  });
});
