import type { CitationDto } from "@doc-chat/shared";

/** One claim: plain text (a React text node, never HTML or Markdown) followed by its [n] buttons. */
export function ClaimText({
  text,
  citations,
  onCite,
}: {
  text: string;
  citations: CitationDto[];
  onCite?: (c: CitationDto) => void;
}) {
  return (
    <p className="text-[15px] leading-[22px] whitespace-pre-wrap">
      {text}
      {citations.map((c) => (
        <button
          key={c.n}
          type="button"
          disabled={!c.available || !onCite}
          onClick={() => onCite?.(c)}
          className="num ml-1 rounded-badge px-1 text-xs text-action hover:bg-action-tint focus-visible:ring-2 focus-visible:ring-ring disabled:text-ink-muted disabled:hover:bg-transparent"
        >
          [{c.n}]
        </button>
      ))}
    </p>
  );
}
