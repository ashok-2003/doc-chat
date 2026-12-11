// Seeds a user's documents straight into the tables (FORCE RLS binds every role, so rows go in through withUser),
// embedded with the fake embedder so the fake query embedding finds them.
import { createHash, randomUUID } from "node:crypto";
import { createFakeProviders } from "@doc-chat/ai";
import { createConversation, ensureUser, withUser } from "@doc-chat/db";
import type { Pool } from "pg";

const embedder = createFakeProviders().embedder;

export type SeedChunk = {
  content: string;
  flagged?: boolean;
  pageStart?: number | null;
  pageEnd?: number | null;
  headingPath?: string[];
};

export type Seeded = { documentId: string; versionId: string; hashes: string[]; fileKey: string };

export async function seedDocument(
  pool: Pool,
  userId: string,
  o: { title: string; chunks: SeedChunk[]; mime?: string; active?: boolean; status?: string },
): Promise<Seeded> {
  const documentId = randomUUID();
  const versionId = randomUUID();
  const fileKey = `users/${userId}/docs/${documentId}/v1`;
  const vectors = await embedder.embedDocuments(o.chunks.map((c) => c.content));
  const hashes = o.chunks.map((c, i) => createHash("sha256").update(`${versionId}|${i}|${c.content}`).digest("hex"));
  await withUser(pool, userId, async ({ client }) => {
    await client.query("INSERT INTO documents (id, user_id, title) VALUES ($1, $2, $3)", [documentId, userId, o.title]);
    await client.query(
      `INSERT INTO document_versions (id, document_id, user_id, version_no, file_key, file_name, sha256, mime, bytes, pages, status)
       VALUES ($1, $2, $3, 1, $4, 'file', $5, $6, 1, 1, $7)`,
      [
        versionId,
        documentId,
        userId,
        fileKey,
        createHash("sha256").update(versionId).digest("hex"),
        o.mime ?? "application/pdf",
        o.status ?? "ready",
      ],
    );
    if (o.active ?? true) {
      await client.query("UPDATE documents SET active_version_id = $1 WHERE id = $2", [versionId, documentId]);
    }
    for (const [ordinal, c] of o.chunks.entries()) {
      const page = c.pageStart === undefined ? 1 : c.pageStart;
      await client.query(
        `INSERT INTO chunk_contents (user_id, hash, embed_model, kind, lang, content, prefix, flagged, embedding)
         VALUES ($1, $2, $3, 'text', 'en', $4, $5, $6, $7::halfvec)`,
        [
          userId,
          hashes[ordinal],
          embedder.model,
          c.content,
          o.title,
          c.flagged ?? false,
          `[${vectors[ordinal]!.join(",")}]`,
        ],
      );
      await client.query(
        `INSERT INTO version_chunks (version_id, user_id, ordinal, content_hash, page_start, page_end, heading_path, confidence)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'high')`,
        [
          versionId,
          userId,
          ordinal,
          hashes[ordinal],
          page,
          c.pageEnd === undefined ? page : c.pageEnd,
          c.headingPath ?? [`Part ${ordinal}`],
        ],
      );
    }
  });
  return { documentId, versionId, hashes, fileKey };
}

export const TERMINATION = "Upon exit, Customer pays a termination fee of $25,000 within 30 days.";
export const WAIVER = "The fee is waived if the vendor breaches the agreement.";
export const RENEWAL = "The agreement renews every year unless either party gives notice.";
export const LEAVE = "Employees get 20 days of paid leave each year.";

/** A new user with a conversation and two documents: an MSA (termination fee, renewal) and a handbook (leave). */
export async function seedUser(pool: Pool, extra: SeedChunk[] = []) {
  const userId = randomUUID();
  await ensureUser(pool, userId);
  const msa = await seedDocument(pool, userId, {
    title: "Acme MSA",
    chunks: [
      { content: `${TERMINATION} ${WAIVER}`, pageStart: 41, headingPath: ["Termination"] },
      { content: RENEWAL, pageStart: 3, headingPath: ["Renewal"] },
      ...extra,
    ],
  });
  const handbook = await seedDocument(pool, userId, {
    title: "Handbook",
    mime: "text/markdown",
    chunks: [{ content: LEAVE, pageStart: null, headingPath: ["Leave"] }],
  });
  const { id: conversationId } = await withUser(pool, userId, (tx) => createConversation(tx, "Test"));
  return { userId, conversationId, msa, handbook };
}
