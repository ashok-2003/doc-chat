"use client";

import { APP_NAME, type CitationDto } from "@doc-chat/shared";
import { useQuery } from "@tanstack/react-query";
import { FileText } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { useState, useSyncExternalStore, type ReactNode } from "react";
import { ChatPane } from "@/components/chat/ChatPane";
import { ConversationList } from "@/components/chat/ConversationList";
import { DocumentsPane } from "@/components/documents/DocumentsPane";
import { SourcePanel } from "@/components/source/SourcePanel";
import { Button } from "@/components/ui/button";
import { getMe } from "@/lib/api";
import { loadFailureMessage } from "@/lib/errors";
import { Sheet, SheetContent, SheetDescription, SheetTitle, SheetTrigger } from "@/components/ui/sheet";

const DESKTOP = "(min-width: 1024px)";

function useIsDesktop(): boolean {
  return useSyncExternalStore(
    (cb) => {
      const mq = window.matchMedia(DESKTOP);
      mq.addEventListener("change", cb);
      return () => mq.removeEventListener("change", cb);
    },
    () => window.matchMedia(DESKTOP).matches,
    () => false,
  );
}

/**
 * A first visit has no cookie, so every parallel request would create its own user. This asks `/api/me` once,
 * and the rest of the app (every other query) is only mounted after it has answered and the cookie is set.
 */
function IdentityGate({ children }: { children: ReactNode }) {
  const me = useQuery({ queryKey: ["me"], queryFn: getMe, staleTime: Infinity });
  if (me.isSuccess) return children;
  if (me.isError) {
    return (
      <div className="flex h-dvh flex-col items-center justify-center gap-3 p-6 text-center" role="alert">
        <p>{loadFailureMessage(me.error, "We could not start your session. Please try again.")}</p>
        <Button variant="outline" onClick={() => void me.refetch()}>
          Try again
        </Button>
      </div>
    );
  }
  return <div className="h-dvh" aria-busy="true" />;
}

/** Layout A: documents | chat | source. Below 1024 px the documents sit in a left sheet and the source in a bottom sheet. */
export function Workspace() {
  return (
    <IdentityGate>
      <WorkspaceLayout />
    </IdentityGate>
  );
}

function WorkspaceLayout() {
  const router = useRouter();
  const params = useSearchParams();
  const conversationId = params.get("c");
  const [source, setSource] = useState<CitationDto | null>(null);
  const desktop = useIsDesktop();

  return (
    <div className="flex h-dvh min-h-0">
      <aside className="hidden w-[280px] shrink-0 border-r bg-surface lg:block">
        <DocumentsPane />
      </aside>

      <main className="flex min-w-0 flex-1 flex-col">
        <header className="flex items-center justify-between gap-2 border-b px-4 py-3 md:px-8">
          <h1 className="font-title text-2xl leading-8 font-medium tracking-tight">{APP_NAME}</h1>
          <div className="flex items-center gap-2">
            <ConversationList
              activeId={conversationId}
              onNew={() => {
                setSource(null);
                router.replace("/", { scroll: false });
              }}
              onSelect={(id) => {
                setSource(null);
                router.replace(`/?c=${encodeURIComponent(id)}`, { scroll: false });
              }}
            />
            <Sheet>
              <SheetTrigger asChild>
                <Button variant="outline" size="sm" className="lg:hidden">
                  <FileText /> Documents
                </Button>
              </SheetTrigger>
              <SheetContent side="left" className="bg-surface">
                <SheetTitle className="sr-only">Your documents</SheetTitle>
                <SheetDescription className="sr-only">Upload, review and delete your documents.</SheetDescription>
                <DocumentsPane />
              </SheetContent>
            </Sheet>
          </div>
        </header>
        <div className="min-h-0 flex-1">
          <ChatPane
            conversationId={conversationId}
            onConversationCreated={(id) => router.replace(`/?c=${encodeURIComponent(id)}`, { scroll: false })}
            onCite={setSource}
          />
        </div>
      </main>

      {source && desktop && (
        <aside className="w-[420px] shrink-0 border-l bg-canvas">
          <SourcePanel citation={source} onClose={() => setSource(null)} />
        </aside>
      )}
      {!desktop && (
        <Sheet open={source !== null} onOpenChange={(open) => !open && setSource(null)}>
          <SheetContent side="bottom" showClose={false} className="h-[75vh]">
            <SheetTitle className="sr-only">Source</SheetTitle>
            <SheetDescription className="sr-only">The passage this answer came from.</SheetDescription>
            {source && <SourcePanel citation={source} onClose={() => setSource(null)} />}
          </SheetContent>
        </Sheet>
      )}
    </div>
  );
}
