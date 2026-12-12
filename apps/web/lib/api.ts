import {
  UsageDtoSchema,
  type CitationDto,
  type DocumentDto,
  type ErrorCode,
  type MessageDto,
  type SseEvent,
  type VersionDto,
  type UsageDto,
} from "@doc-chat/shared";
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

function headerSeconds(res: Response): number | undefined {
  const n = Number(res.headers.get("Retry-After"));
  return Number.isFinite(n) && n > 0 ? Math.ceil(n) : undefined;
}

async function failure(res: Response): Promise<ApiError> {
  try {
    const body = (await res.json()) as { code?: ErrorCode; message?: string; retryAfterSeconds?: number };
    return new ApiError(
      body.code ?? "internal",
      body.message ?? SOMETHING_WRONG,
      body.retryAfterSeconds ?? headerSeconds(res),
    );
  } catch {
    return new ApiError("internal", SOMETHING_WRONG, headerSeconds(res));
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

/** Who this browser is. The first call of a visit: it creates the anonymous user and sets the cookie. */
export async function getMe(): Promise<{ userId: string }> {
  return (await call("/api/me")).json();
}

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

/** A new version of an existing document. */
export async function uploadVersion(documentId: string, file: File): Promise<DocumentDto> {
  const body = new FormData();
  body.append("file", file);
  const res = await call(`/api/documents/${encodeURIComponent(documentId)}/versions`, { method: "POST", body });
  return ((await res.json()) as { document: DocumentDto }).document;
}

/** A document's versions, newest first. */
export async function listVersions(documentId: string): Promise<VersionDto[]> {
  return (await call(`/api/documents/${encodeURIComponent(documentId)}/versions`)).json();
}

/** The answer to "this looks like a new version of ...". */
export async function decideVersion(versionId: string, action: "replace" | "separate"): Promise<void> {
  await call(`/api/versions/${encodeURIComponent(versionId)}/decision`, {
    method: "POST",
    headers: json,
    body: JSON.stringify({ action }),
  });
}

export async function createConversation(title?: string): Promise<string> {
  const res = await call("/api/conversations", { method: "POST", headers: json, body: JSON.stringify({ title }) });
  return ((await res.json()) as { id: string }).id;
}

export type ConversationSummary = { id: string; title: string; createdAt: string };

/** The user's conversations, newest first. */
export async function listConversations(): Promise<ConversationSummary[]> {
  return ((await (await call("/api/conversations")).json()) as { conversations: ConversationSummary[] }).conversations;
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

export async function getSource(c: CitationDto): Promise<SourceDto> {
  const res = await call(`/api/sources/${encodeURIComponent(c.versionId)}/${encodeURIComponent(c.contentHash)}`);
  return res.json();
}

/** Rejects when the body is not a valid usage summary, so the panel stays hidden. */
export async function getUsage(): Promise<UsageDto> {
  return UsageDtoSchema.parse(await (await call("/api/usage")).json());
}
