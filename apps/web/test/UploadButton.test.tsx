import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ERROR_MESSAGES } from "@doc-chat/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PendingUploads, UploadButton } from "@/components/documents/UploadButton";
import { toast } from "sonner";
import { doc } from "./fixtures";

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

function setup(usage = { documents: 0, bytes: 0 }) {
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <UploadButton usage={usage} />
      <ul>
        <PendingUploads />
      </ul>
    </QueryClientProvider>,
  );
  return screen.getByTestId("file-input") as HTMLInputElement;
}

afterEach(() => vi.restoreAllMocks());

describe("UploadButton", () => {
  it("blocks a 26 MB file before upload with the shared message", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch");
    const input = setup();
    const big = new File(["x"], "big.pdf", { type: "application/pdf" });
    Object.defineProperty(big, "size", { value: 26 * 1024 * 1024 });
    await userEvent.upload(input, big);
    expect(toast.error).toHaveBeenCalledWith(ERROR_MESSAGES.file_too_large);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uploads a valid file as multipart field 'file'", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(JSON.stringify({ document: doc("queued") }), { status: 201 }));
    const input = setup();
    await userEvent.upload(input, new File(["hello"], "notes.txt", { type: "text/plain" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/documents");
    expect(init?.method).toBe("POST");
    expect(init?.credentials).toBe("include");
    expect((init?.body as FormData).get("file")).toBeInstanceOf(File);
  });

  it("shows each file as uploading until the server answers", async () => {
    let answer!: (r: Response) => void;
    vi.spyOn(globalThis, "fetch").mockImplementation(() => new Promise<Response>((r) => (answer = r)));
    const input = setup();
    await userEvent.upload(input, new File(["%PDF"], "lease.pdf", { type: "application/pdf" }));
    const button = await screen.findByRole("button", { name: /Uploading/ });
    expect(button).toBeDisabled();
    expect(button.querySelector("[data-spinner]")).not.toBeNull();
    const card = screen.getByRole("status");
    expect(card).toHaveTextContent("lease.pdf");
    expect(card).toHaveTextContent("Uploading and checking the file...");
    answer(new Response(JSON.stringify({ document: doc("queued") }), { status: 201 }));
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    expect(screen.getByRole("button", { name: /Upload/ })).toBeEnabled();
  });

  it("shows every file of a multiple upload, not only the last", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(() => new Promise<Response>(() => {}));
    const input = setup();
    await userEvent.upload(input, [
      new File(["a"], "a.txt", { type: "text/plain" }),
      new File(["b"], "b.txt", { type: "text/plain" }),
    ]);
    await waitFor(() => expect(screen.getAllByRole("status")).toHaveLength(2));
  });

  it("shows the server's message when the upload is refused", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ code: "duplicate_file", message: "You have already uploaded this exact file." }), {
        status: 409,
      }),
    );
    const input = setup();
    await userEvent.upload(input, new File(["hello"], "notes.txt", { type: "text/plain" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("You have already uploaded this exact file."));
  });
});
