import { render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { useEffect, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import PdfPage from "@/components/source/PdfPage";

const ITEMS = [
  "Customer pays a termination fee of $25,000 ",
  "and gives sixty days notice <img src=x onerror=alert(1)>",
];

// Like react-pdf: the text content is reported once per page, and the renderer is called per item.
vi.mock("react-pdf", () => ({
  pdfjs: { GlobalWorkerOptions: {} },
  Document: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Page: ({
    onGetTextSuccess,
    customTextRenderer,
  }: {
    onGetTextSuccess: (c: { items: { str: string }[] }) => void;
    customTextRenderer: (o: { str: string; itemIndex: number }) => string;
  }) => {
    useEffect(() => {
      onGetTextSuccess({ items: ITEMS.map((str) => ({ str })) });
    }, []);
    return (
      <div data-testid="text-layer">
        {ITEMS.map((str, itemIndex) => (
          <span key={itemIndex} dangerouslySetInnerHTML={{ __html: customTextRenderer({ str, itemIndex }) }} />
        ))}
      </div>
    );
  },
}));

describe("PdfPage", () => {
  it("re-highlights when the quote changes on the same page", () => {
    const { rerender } = render(<PdfPage fileUrl="/f.pdf" page={3} quote="a termination fee of $25,000" />);
    expect(screen.getByText("a termination fee of $25,000", { selector: "mark" })).toBeInTheDocument();
    rerender(<PdfPage fileUrl="/f.pdf" page={3} quote="sixty days notice" />);
    expect(screen.getByText("sixty days notice", { selector: "mark" })).toBeInTheDocument();
    expect(document.querySelectorAll("mark")).toHaveLength(1);
  });

  it("shows the quote above the page when it is not on the page", () => {
    render(<PdfPage fileUrl="/f.pdf" page={3} quote="something that is not there" />);
    expect(screen.getByText("something that is not there", { selector: "blockquote" })).toBeInTheDocument();
  });

  it("never lets document text become markup", () => {
    render(<PdfPage fileUrl="/f.pdf" page={3} quote="sixty days notice" />);
    expect(document.querySelector("img")).toBeNull();
  });

  it("keeps the highlight translucent so the page text stays readable", () => {
    render(<PdfPage fileUrl="/f.pdf" page={3} quote="sixty days notice" />);
    const mark = document.querySelector("mark")!;
    expect(mark.closest(".pdf-text")).not.toBeNull();
    const css = readFileSync("app/globals.css", "utf8");
    const rule = /\.pdf-text mark\s*{([^}]*)}/.exec(css)?.[1] ?? "";
    expect(rule).toMatch(/background:\s*rgb\(250 204 21 \/ 0\.35\)/);
    expect(rule).toMatch(/color:\s*transparent/);
  });
});
