import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { AnswerMessage } from "@/components/chat/AnswerMessage";
import { PastAnswerNotice } from "@/components/chat/PastAnswerNotice";
import { cite, msg } from "./fixtures";

describe("PastAnswerNotice", () => {
  it("labels the old version and offers Ask again", async () => {
    const onAskAgain = vi.fn();
    render(<PastAnswerNotice versionNo={2} onAskAgain={onAskAgain} />);
    expect(screen.getByText("Based on v2, since replaced")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Ask again" }));
    expect(onAskAgain).toHaveBeenCalledOnce();
  });

  it("has no button when asking again is not possible", () => {
    render(<PastAnswerNotice versionNo={1} />);
    expect(screen.queryByRole("button")).toBeNull();
  });
});

describe("a replaced answer", () => {
  it("keeps its text, disables every citation (even one still available) and asks again", async () => {
    const onCite = vi.fn();
    const onAskAgain = vi.fn();
    render(
      <AnswerMessage
        m={msg("Notice is 30 days.", { replaced: { versionNo: 1 }, citations: [cite(1, { available: true })] })}
        onCite={onCite}
        onAskAgain={onAskAgain}
      />,
    );
    expect(screen.getByText(/Notice is 30 days\./)).toBeInTheDocument();
    const c = screen.getByRole("button", { name: "[1]" });
    expect(c).toBeDisabled();
    await userEvent.click(c);
    expect(onCite).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Ask again" }));
    expect(onAskAgain).toHaveBeenCalledOnce();
  });

  it("an available answer has no label and its citations open", async () => {
    const onCite = vi.fn();
    render(<AnswerMessage m={msg("Notice is 30 days.")} onCite={onCite} onAskAgain={vi.fn()} />);
    expect(screen.queryByText(/since replaced/)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "[1]" }));
    expect(onCite).toHaveBeenCalled();
  });

  it("an answer that used a deleted document says so", () => {
    render(<AnswerMessage m={msg("x", { status: "source_deleted", claims: [], citations: [] })} />);
    expect(screen.getByText("This answer used a document you deleted")).toBeInTheDocument();
  });
});
