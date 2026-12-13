import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { DocumentCard } from "@/components/documents/DocumentCard";
import { doc } from "./fixtures";

describe("DocumentCard", () => {
  it("shows status as a dot and a word", () => {
    render(<DocumentCard d={doc("reading", { pagesDone: 12, pagesTotal: 40 })} />);
    expect(screen.getByTestId("status-line")).toHaveTextContent("Reading 12 / 40 pages");
    expect(screen.getByText("v1")).toBeInTheDocument();
  });

  it("says a new version is uploading while its request is in flight", () => {
    render(<DocumentCard d={doc("ready")} uploadingVersion />);
    expect(screen.getByRole("status")).toHaveTextContent("Uploading new version...");
  });

  it("shows a failure reason", () => {
    render(<DocumentCard d={doc("failed", {}, { error: "This PDF is password protected." })} />);
    expect(screen.getByText("Failed")).toBeInTheDocument();
    expect(screen.getByText("This PDF is password protected.")).toBeInTheDocument();
  });

  it("asks for confirmation before deleting", async () => {
    const onDelete = vi.fn();
    render(<DocumentCard d={doc("ready")} onDelete={onDelete} />);
    await userEvent.click(screen.getByRole("button", { name: "More actions" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    expect(onDelete).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Delete document" }));
    expect(onDelete).toHaveBeenCalledWith("doc-1");
  });
});
