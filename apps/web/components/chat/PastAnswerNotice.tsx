import { Button } from "@/components/ui/button";

/**
 * The label on an answer whose source document was replaced by a newer version, with a way to ask the question again
 * against what is stored now. The answer's text and citations stay on screen, but its citations no longer open.
 */
export function PastAnswerNotice({ versionNo, onAskAgain }: { versionNo: number; onAskAgain?: () => void }) {
  return (
    <div className="mb-2 flex flex-wrap items-center gap-2">
      <p className="rounded-badge bg-surface px-1.5 text-xs text-ink-muted">Based on v{versionNo}, since replaced</p>
      {onAskAgain && (
        <Button type="button" variant="outline" size="sm" className="h-6 px-2 text-xs" onClick={onAskAgain}>
          Ask again
        </Button>
      )}
    </div>
  );
}
