// Conversations, their messages and the citations behind each answer (spec §11), plus the chunk a citation opens in
// the source panel. An answer's content is JSON { claims, missing }: only claims that passed verification are stored.
import { randomUUID } from "node:crypto";
import type { CitationDto, MessageDto } from "@doc-chat/shared";
import { citations, conversations, messages } from "../schema.js";
import type { UserTx } from "../with-user.js";

export type StoredClaim = { text: string; citations: number[] };
export type PartlyNote = { title: string; searchablePages: number; totalPages: number };
export type StoredCitation = Omit<CitationDto, "available" | "title" | "flagged">;

export async function createConversation(tx: UserTx, title: string): Promise<{ id: string }> {
  const id = randomUUID();
  await tx.db.insert(conversations).values({ id, userId: tx.userId, title });
  return { id };
}

/** False for an id that does not exist or belongs to another user (row-level security hides it). */
export async function conversationExists(tx: UserTx, conversationId: string): Promise<boolean> {
  const { rowCount } = await tx.client.query("SELECT 1 FROM conversations WHERE id = $1", [conversationId]);
  return (rowCount ?? 0) > 0;
}

/** Newest first. */
export async function listConversations(tx: UserTx): Promise<{ id: string; title: string; createdAt: string }[]> {
  const { rows } = await tx.client.query<{ id: string; title: string; createdAt: Date }>(
    `SELECT id, title, created_at AS "createdAt" FROM conversations ORDER BY created_at DESC, id DESC`,
  );
  return rows.map((r) => ({ id: r.id, title: r.title, createdAt: r.createdAt.toISOString() }));
}

/** Renames a conversation that still has the title `from`; a title the user chose is left alone. */
export async function renameConversationIfTitled(
  tx: UserTx,
  conversationId: string,
  from: string,
  to: string,
): Promise<void> {
  await tx.client.query("UPDATE conversations SET title = $3 WHERE id = $1 AND title = $2", [conversationId, from, to]);
}

/** The question, stored before it is answered. Throws for a conversation this user does not own (foreign key). */
export async function saveUserMessage(tx: UserTx, conversationId: string, text: string): Promise<string> {
  const id = randomUUID();
  await tx.db
    .insert(messages)
    .values({ id, conversationId, userId: tx.userId, role: "user", content: text, status: "complete" });
  return id;
}

/**
 * Stores an answer: content JSON { claims, missing, partlySearchable } and one citations row per citation number. The cited documents
 * are locked (FOR SHARE) first, so a concurrent delete waits and then redacts this answer like any other. If one of
 * them is already gone (deleted while the answer was written), the answer is stored the way deleteDocument leaves
 * such answers: status "source_deleted", no content, no citations.
 */
export async function saveAnswer(
  tx: UserTx,
  a: {
    conversationId: string;
    status: string;
    claims: StoredClaim[];
    missing: string | null;
    citations: StoredCitation[];
    /** Documents that were only partly searchable when this was answered, shown again after a reload. */
    partlySearchable?: PartlyNote[];
  },
): Promise<string> {
  const id = randomUUID();
  const documentIds = [...new Set(a.citations.map((c) => c.documentId))].sort();
  let sourceGone = false;
  if (documentIds.length > 0) {
    const { rowCount } = await tx.client.query(
      "SELECT 1 FROM documents WHERE id = ANY($1::uuid[]) ORDER BY id FOR SHARE",
      [documentIds],
    );
    sourceGone = (rowCount ?? 0) < documentIds.length;
  }

  await tx.db.insert(messages).values({
    id,
    conversationId: a.conversationId,
    userId: tx.userId,
    role: "assistant",
    content: sourceGone
      ? null
      : JSON.stringify({ claims: a.claims, missing: a.missing, partlySearchable: a.partlySearchable ?? [] }),
    status: sourceGone ? "source_deleted" : a.status,
  });
  if (!sourceGone && a.citations.length > 0) {
    await tx.db
      .insert(citations)
      .values(a.citations.map((c) => ({ id: randomUUID(), messageId: id, userId: tx.userId, ...c })));
  }
  return id;
}

type MessageRow = { id: string; role: "user" | "assistant"; status: string; content: string | null; createdAt: Date };
type CitationRow = StoredCitation & {
  messageId: string;
  title: string;
  flagged: boolean;
  available: boolean;
  superseded: boolean;
  versionNo: number | null;
};

/** An answer's stored content; text that is not answer JSON is shown as is. */
function parseAnswer(content: string | null): {
  text: string | null;
  claims: StoredClaim[];
  missing: string | null;
  partlySearchable: PartlyNote[];
} {
  if (content === null) return { text: null, claims: [], missing: null, partlySearchable: [] };
  try {
    const v = JSON.parse(content) as { claims?: unknown; missing?: unknown; partlySearchable?: unknown };
    if (Array.isArray(v.claims)) {
      return {
        text: null,
        claims: v.claims as StoredClaim[],
        missing: typeof v.missing === "string" ? v.missing : null,
        partlySearchable: Array.isArray(v.partlySearchable) ? (v.partlySearchable as PartlyNote[]) : [],
      };
    }
  } catch {
    // not answer JSON
  }
  return { text: content, claims: [], missing: null, partlySearchable: [] };
}

/**
 * The conversation's messages, oldest first. A citation is `available` while the version it cites is still its
 * document's active version; `replaced` names the cited version (the lowest citation number's) once any cited version
 * was superseded. `flagged` comes from the cited chunk's content while it is still stored. Another user's conversation
 * reads as empty.
 */
export async function listMessages(tx: UserTx, conversationId: string): Promise<MessageDto[]> {
  const { rows: rowsOfMessages } = await tx.client.query<MessageRow>(
    `SELECT id, role, status, content, created_at AS "createdAt" FROM messages
     WHERE conversation_id = $1
     ORDER BY created_at, role = 'assistant', id`,
    [conversationId],
  );
  const { rows: rowsOfCitations } = await tx.client.query<CitationRow>(
    `SELECT c.message_id AS "messageId", c.n, c.document_id AS "documentId", c.version_id AS "versionId",
            c.content_hash AS "contentHash", c.page_start AS "pageStart", c.page_end AS "pageEnd",
            c.heading_path AS "headingPath", c.quote, d.title,
            EXISTS (SELECT 1 FROM chunk_contents cc WHERE cc.hash = c.content_hash AND cc.flagged) AS flagged,
            coalesce(d.active_version_id = c.version_id, false) AS available,
            coalesce(v.status = 'superseded', false) AS superseded, v.version_no AS "versionNo"
     FROM citations c
     JOIN messages m ON m.id = c.message_id
     JOIN documents d ON d.id = c.document_id
     LEFT JOIN document_versions v ON v.id = c.version_id
     WHERE m.conversation_id = $1
     ORDER BY c.message_id, c.n`,
    [conversationId],
  );
  const byMessage = new Map<string, CitationRow[]>();
  for (const c of rowsOfCitations) {
    const list = byMessage.get(c.messageId);
    if (list) list.push(c);
    else byMessage.set(c.messageId, [c]);
  }

  return rowsOfMessages.map((m) => {
    const cited = byMessage.get(m.id) ?? [];
    const answer =
      m.role === "assistant"
        ? parseAnswer(m.content)
        : { text: m.content, claims: [], missing: null, partlySearchable: [] };
    const replacedBy = cited.find((c) => c.superseded && c.versionNo !== null);
    return {
      id: m.id,
      role: m.role,
      status: m.status,
      text: answer.text,
      claims: answer.claims,
      missing: answer.missing,
      partlySearchable: answer.partlySearchable,
      citations: cited.map((c) => ({
        n: c.n,
        documentId: c.documentId,
        versionId: c.versionId,
        contentHash: c.contentHash,
        title: c.title,
        pageStart: c.pageStart,
        pageEnd: c.pageEnd,
        headingPath: c.headingPath,
        quote: c.quote,
        flagged: c.flagged,
        available: c.available,
      })),
      replaced: replacedBy ? { versionNo: replacedBy.versionNo! } : null,
      createdAt: m.createdAt.toISOString(),
    };
  });
}

export type SourceChunk = {
  text: string;
  prefix: string;
  pageStart: number | null;
  pageEnd: number | null;
  headingPath: string[];
  flagged: boolean;
  mime: string;
  fileKey: string;
  /** The version is its document's active version (its file is still stored). */
  isActive: boolean;
};

/**
 * The first chunk, by ordinal, with this content hash in this version, or null: no such version for this user, or the
 * chunk is gone (a superseded version's chunks are deleted).
 */
export async function getSourceChunk(tx: UserTx, versionId: string, contentHash: string): Promise<SourceChunk | null> {
  const { rows } = await tx.client.query<SourceChunk>(
    `SELECT cc.content AS text, cc.prefix, vc.page_start AS "pageStart", vc.page_end AS "pageEnd",
            vc.heading_path AS "headingPath", cc.flagged, v.mime, v.file_key AS "fileKey",
            coalesce(d.active_version_id = v.id, false) AS "isActive"
     FROM version_chunks vc
     JOIN document_versions v ON v.id = vc.version_id
     JOIN documents d ON d.id = v.document_id
     JOIN chunk_contents cc ON cc.user_id = vc.user_id AND cc.hash = vc.content_hash
     WHERE vc.version_id = $1 AND vc.content_hash = $2
     ORDER BY vc.ordinal
     LIMIT 1`,
    [versionId, contentHash],
  );
  return rows[0] ?? null;
}

/**
 * A stored answer to copy for an identical question (answer cache, Task 20): its status, claims and citations, each
 * citation with the first ordinal in its version holding that content hash (null when the chunk is gone). Null for a
 * message that is not an answer of this user's, or has no answer content (redacted).
 */
export async function getAnswerForCopy(
  tx: UserTx,
  messageId: string,
): Promise<{
  status: string;
  claims: StoredClaim[];
  missing: string | null;
  citations: (StoredCitation & { ordinal: number | null })[];
} | null> {
  const { rows } = await tx.client.query<{ status: string; content: string | null }>(
    "SELECT status, content FROM messages WHERE id = $1 AND role = 'assistant'",
    [messageId],
  );
  const m = rows[0];
  if (!m || m.content === null) return null;
  const answer = parseAnswer(m.content);
  if (answer.text !== null) return null;
  const { rows: cited } = await tx.client.query<StoredCitation & { ordinal: number | null }>(
    `SELECT c.n, c.document_id AS "documentId", c.version_id AS "versionId", c.content_hash AS "contentHash",
            c.page_start AS "pageStart", c.page_end AS "pageEnd", c.heading_path AS "headingPath", c.quote,
            (SELECT min(vc.ordinal)::int FROM version_chunks vc
             WHERE vc.version_id = c.version_id AND vc.content_hash = c.content_hash) AS ordinal
     FROM citations c WHERE c.message_id = $1 ORDER BY c.n`,
    [messageId],
  );
  return { status: m.status, claims: answer.claims, missing: answer.missing, citations: cited };
}
