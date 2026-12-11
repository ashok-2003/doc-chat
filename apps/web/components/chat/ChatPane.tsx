"use client";

import type { CitationDto, MessageDto, SseEvent } from "@doc-chat/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { ApiError, ask, createConversation, listMessages } from "@/lib/api";
import { AnswerMessage } from "./AnswerMessage";
import { Composer } from "./Composer";

type Live = { question: string; message: MessageDto; progress: string | null; done: boolean };

function liveMessage(): MessageDto {
  return {
    id: "live",
    role: "assistant",
    status: "answered",
    text: null,
    claims: [],
    missing: null,
    citations: [],
    replaced: null,
    createdAt: new Date().toISOString(),
  };
}

/** Folds one SSE event into the in-progress answer. Claims render as they arrive. */
function apply(live: Live, e: SseEvent): Live {
  const m = live.message;
  switch (e.type) {
    case "progress":
      return { ...live, progress: e.message };
    case "citation": {
      const c: CitationDto = {
        n: e.n,
        documentId: e.documentId,
        versionId: e.versionId,
        contentHash: e.contentHash,
        title: e.title,
        pageStart: e.pageStart,
        pageEnd: e.pageEnd,
        headingPath: e.headingPath,
        quote: e.quote,
        flagged: e.flagged,
        available: e.available,
      };
      return { ...live, message: { ...m, citations: [...m.citations.filter((x) => x.n !== c.n), c] } };
    }
    case "claim": {
      const claims = [...m.claims];
      claims[e.index] = { text: e.text, citations: e.citations };
      return { ...live, message: { ...m, claims } };
    }
    case "done":
      return { ...live, done: true, message: { ...m, status: e.status, missing: e.missing } };
    case "error":
      return live;
  }
}

export function ChatPane({
  conversationId,
  onConversationCreated,
  onCite,
}: {
  conversationId: string | null;
  onConversationCreated: (id: string) => void;
  onCite: (c: CitationDto) => void;
}) {
  const client = useQueryClient();
  const [live, setLive] = useState<Live | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const messages = useQuery({
    queryKey: ["messages", conversationId],
    queryFn: () => listMessages(conversationId!),
    enabled: conversationId !== null && live === null,
  });

  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight });
  }, [messages.data, live]);

  async function submit(question: string) {
    let state: Live = { question, message: liveMessage(), progress: null, done: false };
    setLive(state);
    const abort = new AbortController();
    controller.current = abort;
    try {
      const id = conversationId ?? (await createConversation());
      if (conversationId === null) onConversationCreated(id);
      for await (const e of ask(id, question, undefined, abort.signal)) {
        if (e.type === "error") {
          const wait = e.retryAfterSeconds ? ` Try again in ${e.retryAfterSeconds} s.` : "";
          toast.error(`${e.message}${wait}`);
          continue;
        }
        state = apply(state, e);
        setLive(state);
      }
      await client.fetchQuery({ queryKey: ["messages", id], queryFn: () => listMessages(id), staleTime: 0 });
    } catch (err) {
      if (abort.signal.aborted) return;
      toast.error(err instanceof ApiError ? err.message : "Something went wrong. Please try again.");
    } finally {
      if (!abort.signal.aborted) setLive(null);
    }
  }

  const past = messages.data ?? [];

  return (
    <section aria-label="Chat" className="flex h-full min-h-0 flex-col">
      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto px-4 py-6 md:px-8">
        <div className="mx-auto flex max-w-2xl flex-col gap-6">
          {past.length === 0 && !live && (
            <p className="mt-10 text-center text-sm text-ink-muted">Ask a question about your documents.</p>
          )}
          {past.map((m) =>
            m.role === "user" ? (
              <UserBubble key={m.id} text={m.text ?? ""} />
            ) : (
              <AnswerMessage key={m.id} m={m} onCite={onCite} />
            ),
          )}
          {live && (
            <>
              <UserBubble text={live.question} />
              <AnswerMessage m={live.message} onCite={onCite} streaming={!live.done} progress={live.progress} />
            </>
          )}
        </div>
      </div>
      <Composer disabled={live !== null} onSubmit={submit} />
    </section>
  );
}

function UserBubble({ text }: { text: string }) {
  return <p className="max-w-[85%] self-end rounded-lg bg-surface px-3 py-2 text-[15px] whitespace-pre-wrap">{text}</p>;
}
