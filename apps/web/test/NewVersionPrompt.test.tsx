import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DocumentCard } from "@/components/documents/DocumentCard";
import { NewVersionPrompt } from "@/components/documents/NewVersionPrompt";
import { StatusLine } from "@/components/documents/StatusLine";
import { toast } from "sonner";
import { doc, version } from "./fixtures";

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

afterEach(() => vi.restoreAllMocks());

const held = () =>
  doc(
    "needs_decision",
    { similarTo: { documentId: "doc-0", title: "Acme_MSA.pdf", match: 0.98 } },
    { id: "ver-9", fileName: "Acme_MSA_final.pdf" },
  );

function wrap(ui: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const invalidate = vi.spyOn(client, "invalidateQueries");
  render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
  return { invalidate };
}

describe("NewVersionPrompt", () => {
  it("says which document it looks like, with the match, and offers both answers", () => {
    wrap(<NewVersionPrompt d={held()} nextVersionNo={3} />);
    const group = screen.getByRole("group", { name: "New version?" });
    expect(group).toHaveTextContent("Looks like a new version of Acme_MSA.pdf (98% of pages match).");
    expect(screen.getByRole("button", { name: "Replace as v3" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Keep as separate document" })).toBeEnabled();
  });

  it("Replace posts the decision and refreshes the list", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
    const { invalidate } = wrap(<NewVersionPrompt d={held()} nextVersionNo={3} />);
    await userEvent.click(screen.getByRole("button", { name: "Replace as v3" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/versions/ver-9/decision");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({ action: "replace" });
    await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ["documents"] }));
  });

  it("Keep as separate document posts 'separate'; both buttons wait while it is sent", async () => {
    let finish: (r: Response) => void = () => {};
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(() => new Promise<Response>((resolve) => (finish = resolve)));
    wrap(<NewVersionPrompt d={held()} nextVersionNo={3} />);
    await userEvent.click(screen.getByRole("button", { name: "Keep as separate document" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Replace as v3" })).toBeDisabled());
    expect(screen.getByRole("button", { name: "Keep as separate document" })).toBeDisabled();
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).toEqual({ action: "separate" });
    finish(new Response(null, { status: 204 }));
  });

  it("shows the server's plain message when the answer is refused", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          code: "version_in_progress",
          message: "A newer version of this document is still being processed.",
        }),
        { status: 409 },
      ),
    );
    wrap(<NewVersionPrompt d={held()} nextVersionNo={3} />);
    await userEvent.click(screen.getByRole("button", { name: "Replace as v3" }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("A newer version of this document is still being processed."),
    );
    expect(screen.getByRole("button", { name: "Replace as v3" })).toBeEnabled();
  });

  it("is what the status line shows for a version that needs a decision", () => {
    wrap(<StatusLine d={held()} nextVersionNo={2} />);
    expect(screen.getByTestId("status-line")).toHaveTextContent("Needs your decision");
    expect(screen.getByRole("button", { name: "Replace as v2" })).toBeInTheDocument();
  });
});

describe("version reuse line and menu", () => {
  it("a ready v2 says how many pages it reused from v1", () => {
    render(<StatusLine d={doc("ready", { pagesReused: 299, pagesTotal: 300 }, { versionNo: 2 })} />);
    expect(screen.getByTestId("status-line")).toHaveTextContent("Reused 299 of 300 pages from v1");
  });

  it("the menu uploads a new version of this document", async () => {
    const onUploadVersion = vi.fn();
    render(<DocumentCard d={doc("ready")} onDelete={vi.fn()} onUploadVersion={onUploadVersion} />);
    await userEvent.click(screen.getByRole("button", { name: "More actions" }));
    expect(screen.getByRole("menuitem", { name: "Version history" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Delete" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Upload new version" })).toBeInTheDocument();
    const file = new File(["x"], "v2.pdf", { type: "application/pdf" });
    // the menu's modal layer blocks pointer events on the hidden input, which the menu item clicks itself
    fireEvent.change(screen.getByTestId("version-input"), { target: { files: [file] } });
    expect(onUploadVersion).toHaveBeenCalledWith("doc-1", file);
  });

  it("Upload new version is unavailable while a version is being processed", async () => {
    render(<DocumentCard d={doc("reading")} onDelete={vi.fn()} onUploadVersion={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "More actions" }));
    expect(screen.getByRole("menuitem", { name: "Upload new version" })).toHaveAttribute("aria-disabled", "true");
  });

  it("Version history lists the versions newest first", async () => {
    const versions = [
      version("ready", { pagesReused: 299, pagesTotal: 300 }, { id: "v2", versionNo: 2, fileName: "msa_v2.pdf" }),
      version("superseded", {}, { id: "v1", versionNo: 1, fileName: "msa_v1.pdf" }),
    ];
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify(versions)));
    wrap(<DocumentCard d={doc("ready")} onDelete={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "More actions" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Version history" }));
    const list = await screen.findByRole("list", { name: "Versions, newest first" });
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/documents/doc-1/versions");
    const rows = Array.from(list.querySelectorAll("li"));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("msa_v2.pdf");
    expect(rows[0]).toHaveTextContent("v2Ready");
    expect(rows[0]).toHaveTextContent("Reused 299 of 300 pages from v1");
    expect(rows[1]).toHaveTextContent("msa_v1.pdf");
    expect(rows[1]).toHaveTextContent("Replaced");
  });
});
