import type { CitationDto, DocumentDto, ErrorCode, MessageDto, SseEvent } from "@doc-chat/shared";
import { parseSse } from "./sse";

export type UsageSummary = { documents: number; bytes: number };
export type SourceDto = {
  text: string;
  prefix: string;
  pageStart: number | null;
  pageEnd: number | null;
  headingPath: string[];
  flagged: boolean;
  mime: string;
  fileUrl: string | null;
};

export class ApiError extends Error {
  constructor(
    public readonly code: ErrorCode | "network",
    message: string,
    public readonly retryAfterSeconds?: number,
  ) {
    super(message);
  }
}

const SOMETHING_WRONG = "Something went wrong. Please try again.";

async function failure(res: Response): Promise<ApiError> {
  try {
    const body = (await res.json()) as { code?: ErrorCode; message?: string; retryAfterSeconds?: number };
    return new ApiError(body.code ?? "internal", body.message ?? SOMETHING_WRONG, body.retryAfterSeconds);
  } catch {
    return new ApiError("internal", SOMETHING_WRONG);
  }
}

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(path, { ...init, credentials: "include" });
  } catch {
    throw new ApiError("network", "We could not reach the server. Check your connection and try again.");
  }
  if (!res.ok) throw await failure(res);
  return res;
}

const json = { "Content-Type": "application/json" };

export async function listDocuments(): Promise<{ documents: DocumentDto[]; usage: UsageSummary }> {
  return (await call("/api/documents")).json();
}

export async function uploadDocument(file: File): Promise<DocumentDto> {
  const body = new FormData();
  body.append("file", file);
  const res = await call("/api/documents", { method: "POST", body });
  return ((await res.json()) as { document: DocumentDto }).document;
}

export async function deleteDocument(id: string): Promise<void> {
  await call(`/api/documents/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function createConversation(title?: string): Promise<string> {
  const res = await call("/api/conversations", { method: "POST", headers: json, body: JSON.stringify({ title }) });
  return ((await res.json()) as { id: string }).id;
}

export async function listMessages(conversationId: string): Promise<MessageDto[]> {
  const res = await call(`/api/conversations/${encodeURIComponent(conversationId)}/messages`);
  return ((await res.json()) as { messages: MessageDto[] }).messages;
}

/** Streams the answer to a question as validated SSE events. */
export async function* ask(
  conversationId: string,
  question: string,
  documentIds?: string[],
  signal?: AbortSignal,
): AsyncIterable<SseEvent> {
  const res = await call(`/api/conversations/${encodeURIComponent(conversationId)}/ask`, {
    method: "POST",
    headers: json,
    body: JSON.stringify({ question, documentIds }),
    signal,
  });
  if (!res.body) throw new ApiError("internal", SOMETHING_WRONG);
  yield* parseSse(res.body);
}

/**
 * The source route is keyed by the chunk's ordinal. CitationDto does not carry it yet, so use `ordinal` when the API
 * sends one and fall back to the citation number. Kept in one place so the contract gap is a one-line fix.
 */
export function sourceOrdinal(c: CitationDto): number {
  const ordinal = (c as CitationDto & { ordinal?: number }).ordinal;
  return typeof ordinal === "number" ? ordinal : c.n;
}

export async function getSource(c: CitationDto): Promise<SourceDto> {
  const res = await call(`/api/sources/${encodeURIComponent(c.versionId)}/${sourceOrdinal(c)}`);
  return res.json();
}
