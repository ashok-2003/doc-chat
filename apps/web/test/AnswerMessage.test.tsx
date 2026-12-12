import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { AnswerMessage } from "@/components/chat/AnswerMessage";
import { cite, msg } from "./fixtures";

describe("AnswerMessage", () => {
  it("renders claims as plain text even when they contain HTML", () => {
    render(<AnswerMessage m={msg("<img src=x onerror=alert(1)>")} />);
    expect(document.querySelector("img")).toBeNull();
    expect(screen.getByText(/<img src=x/)).toBeInTheDocument();
  });

  it("does not turn URLs or Markdown into links or formatting", () => {
    render(<AnswerMessage m={msg("See **bold** and https://evil.example/x.png and [a](http://b.c)")} />);
    expect(document.querySelector("a")).toBeNull();
    expect(document.querySelector("strong")).toBeNull();
    expect(screen.getByText(/\*\*bold\*\*/)).toBeInTheDocument();
  });

  it("opens the source panel on [n]", async () => {
    const onCite = vi.fn();
    render(<AnswerMessage m={msg("The fee is $25,000.")} onCite={onCite} />);
    await userEvent.click(screen.getByRole("button", { name: "[1]" }));
    expect(onCite).toHaveBeenCalledWith(expect.objectContaining({ n: 1, versionId: "ver-1" }));
  });

  it("shows 'Not in your documents' with the missing text", () => {
    render(
      <AnswerMessage
        m={msg("x", { status: "insufficient", claims: [], citations: [], missing: "the parking policy" })}
      />,
    );
    expect(screen.getByText("Not in your documents")).toBeInTheDocument();
    expect(screen.getByText("the parking policy")).toBeInTheDocument();
  });

  it("names partly searchable documents under 'Not in your documents', from the stored message (M3)", () => {
    render(
      <AnswerMessage
        m={msg("x", {
          status: "insufficient",
          claims: [],
          citations: [],
          partlySearchable: [{ title: "Acme MSA", searchablePages: 180, totalPages: 300 }],
        })}
      />,
    );
    expect(screen.getByText(/Acme MSA \(180 of 300 pages\)/)).toBeInTheDocument();
  });

  it("shows a partial answer with what is missing", () => {
    render(<AnswerMessage m={msg("Q3 revenue was 4.2 Cr.", { status: "partial", missing: "the Q3 profit margin" })} />);
    expect(screen.getByText("Q3 revenue was 4.2 Cr.")).toBeInTheDocument();
    expect(screen.getByText("the Q3 profit margin")).toBeInTheDocument();
  });

  it("replaces a deleted-source answer", () => {
    render(<AnswerMessage m={msg("secret", { status: "source_deleted", claims: [], citations: [] })} />);
    expect(screen.getByText("This answer used a document you deleted")).toBeInTheDocument();
  });

  it("labels a replaced source and does not open its citations", async () => {
    const onCite = vi.fn();
    render(
      <AnswerMessage
        m={msg("Notice is 30 days.", { replaced: { versionNo: 1 }, citations: [cite(1, { available: false })] })}
        onCite={onCite}
      />,
    );
    expect(screen.getByText("Based on v1, since replaced")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "[1]" })).toBeDisabled();
  });

  it("shows progress text before the first claim while streaming", () => {
    render(<AnswerMessage m={msg("", { claims: [], citations: [] })} streaming progress="Searching 7 documents" />);
    expect(screen.getByText("Searching 7 documents")).toBeInTheDocument();
  });
});
