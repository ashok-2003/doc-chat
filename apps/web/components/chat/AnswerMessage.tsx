import type { CitationDto, MessageDto } from "@doc-chat/shared";
import { ClaimText } from "./ClaimText";
import { PastAnswerNotice } from "./PastAnswerNotice";

export function AnswerMessage({
  m,
  onCite,
  onAskAgain,
  streaming = false,
  progress = null,
}: {
  m: MessageDto;
  onCite?: (c: CitationDto) => void;
  /** Re-asks the question this answer was for; offered on an answer whose sources were replaced. */
  onAskAgain?: () => void;
  streaming?: boolean;
  progress?: string | null;
}) {
  if (m.status === "source_deleted") {
    return <p className="text-sm text-ink-muted">This answer used a document you deleted</p>;
  }

  const byN = new Map(m.citations.map((c) => [c.n, c]));
  const insufficient = m.status === "insufficient" && !streaming;
  const hasClaims = m.claims.length > 0;

  if (insufficient && !hasClaims) {
    return (
      <div className="border-l-2 border-ai pl-4">
        <p className="text-[15px] font-medium">Not in your documents</p>
        {m.missing && <p className="mt-1 text-sm text-ink-muted">{m.missing}</p>}
        <PartlyNote notes={m.partlySearchable} />
      </div>
    );
  }

  return (
    <div className="border-l-2 border-ai pl-4">
      {m.replaced && <PastAnswerNotice versionNo={m.replaced.versionNo} onAskAgain={onAskAgain} />}
      {!hasClaims && streaming && progress && <p className="text-sm text-ink-muted">{progress}</p>}
      {!hasClaims && !streaming && m.text && <p className="text-[15px] whitespace-pre-wrap">{m.text}</p>}
      <div className="flex flex-col gap-2">
        {m.claims.map((claim, i) => (
          <ClaimText
            key={i}
            text={claim.text}
            citations={claim.citations.flatMap((n) => byN.get(n) ?? [])}
            onCite={m.replaced ? undefined : onCite}
          />
        ))}
      </div>
      {streaming && hasClaims && <p className="mt-2 text-sm text-ink-muted">checking next claim...</p>}
      {m.status === "interrupted" && <p className="mt-2 text-sm text-ink-muted">This answer was interrupted.</p>}
      {m.missing && !streaming && (
        <p className="mt-3 text-sm">
          <span className="text-ink-muted">Not covered by your documents: </span>
          <span>{m.missing}</span>
        </p>
      )}
    </div>
  );
}

/** Which documents are only partly read, so "not in your documents" is not taken for "not in the file". */
function PartlyNote({ notes }: { notes: MessageDto["partlySearchable"] }) {
  if (notes.length === 0) return null;
  return (
    <p className="mt-1 text-sm text-ink-muted">
      Only part of some documents is searchable yet:{" "}
      {notes.map((n) => `${n.title} (${n.searchablePages} of ${n.totalPages} pages)`).join(", ")}.
    </p>
  );
}
