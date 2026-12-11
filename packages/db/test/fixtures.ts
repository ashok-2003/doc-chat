// One isolation fixture per public table, and one cross-user probe per foreign key between user tables.
// isolation.test.ts inserts user A's rows with the fixtures, in this order (parents first, in one transaction), runs its
// checks on every table and every foreign key, and fails if a public table has no fixture or a foreign key no probe
// here: add them whenever you add a table or a foreign key.
import { randomUUID } from "node:crypto";
import { schema, type UserTx } from "../src/index.js";

/** User A's parent rows, which child fixtures point at. */
export type Parents = { documentId: string; versionId: string; conversationId: string; messageId: string };

/** Inserts one row owned by `owner` into the fixture's table. */
export type TableFixture = (tx: UserTx, owner: string, parents: Parents) => Promise<unknown>;

export const newParents = (): Parents => ({
  documentId: randomUUID(),
  versionId: randomUUID(),
  conversationId: randomUUID(),
  messageId: randomUUID(),
});

const pageHash = "fixture-page-hash";
const chunkHash = "fixture-chunk-hash";
const embedModel = "fixture-embed";

export const fixtures: Record<string, TableFixture> = {
  users: (tx, owner) => tx.db.insert(schema.users).values({ id: owner }),
  users_corpus: (tx, owner) => tx.db.insert(schema.usersCorpus).values({ userId: owner }),
  // active_version_id points at a version inserted later in the same transaction (the foreign key is deferred).
  documents: (tx, owner, p) =>
    tx.db
      .insert(schema.documents)
      .values({ id: p.documentId, userId: owner, title: "Contract", activeVersionId: p.versionId }),
  document_versions: (tx, owner, p) =>
    tx.db.insert(schema.documentVersions).values({
      id: p.versionId,
      documentId: p.documentId,
      userId: owner,
      versionNo: 1,
      fileKey: `users/${owner}/docs/${p.documentId}/v1`,
      fileName: "contract.pdf",
      sha256: "0".repeat(64),
      mime: "application/pdf",
      bytes: 1024,
      pages: 1,
      status: "ready",
    }),
  version_pages: (tx, owner, p) =>
    tx.db.insert(schema.versionPages).values({ versionId: p.versionId, userId: owner, pageNo: 1, pageHash }),
  page_parses: (tx, owner) =>
    tx.db.insert(schema.pageParses).values({
      userId: owner,
      pageHash,
      parserVersion: "fixture-parser",
      markdown: "Fixture page",
      confidence: "high",
      source: "text_layer",
    }),
  chunk_contents: (tx, owner) =>
    tx.db.insert(schema.chunkContents).values({
      userId: owner,
      hash: chunkHash,
      embedModel,
      kind: "text",
      lang: "en",
      content: "Fixture chunk",
      prefix: "Contract",
      flagged: false,
      embedding: Array.from({ length: 1536 }, () => 0.01),
    }),
  version_chunks: (tx, owner, p) =>
    tx.db.insert(schema.versionChunks).values({
      versionId: p.versionId,
      userId: owner,
      ordinal: 0,
      contentHash: chunkHash,
      pageStart: 1,
      pageEnd: 1,
      headingPath: ["Contract"],
      confidence: "high",
    }),
  conversations: (tx, owner, p) =>
    tx.db.insert(schema.conversations).values({ id: p.conversationId, userId: owner, title: "Fixture conversation" }),
  messages: (tx, owner, p) =>
    tx.db.insert(schema.messages).values({
      id: p.messageId,
      conversationId: p.conversationId,
      userId: owner,
      role: "assistant",
      content: "Fixture answer",
      status: "complete",
    }),
  citations: (tx, owner, p) =>
    tx.db.insert(schema.citations).values({
      id: randomUUID(),
      messageId: p.messageId,
      userId: owner,
      n: 1,
      documentId: p.documentId,
      versionId: p.versionId,
      contentHash: chunkHash,
      quote: "Fixture",
      pageStart: 1,
      pageEnd: 1,
      headingPath: ["Contract"],
    }),
  ai_usage: (tx, owner) =>
    tx.db.insert(schema.aiUsage).values({
      userId: owner,
      kind: "embed",
      model: embedModel,
      inputTokens: 10,
      outputTokens: 0,
      costUsd: 0.000001,
    }),
};

/**
 * For each foreign key between user tables (by constraint name), a row of the current user that points through that
 * key at `other`'s parent row and at the current user's own parents (`own`) everywhere else. Each one must be
 * rejected: a user can't attach rows to, block, or detect another user's rows. Values that are unique per table
 * (ids, version 2, page 2, ordinal 1, the sha256) differ from both users' fixture rows, so only the foreign key can
 * refuse the row.
 */
export const crossUserProbes: Record<string, (tx: UserTx, own: Parents, other: Parents) => Promise<unknown>> = {
  documents_active_version_fk: (tx, _own, other) =>
    tx.db
      .insert(schema.documents)
      .values({ id: randomUUID(), userId: tx.userId, title: "Probe", activeVersionId: other.versionId }),
  document_versions_document_fk: (tx, _own, other) =>
    tx.db.insert(schema.documentVersions).values({
      id: randomUUID(),
      documentId: other.documentId,
      userId: tx.userId,
      versionNo: 2,
      fileKey: "probe",
      fileName: "probe.pdf",
      sha256: "f".repeat(64),
      mime: "application/pdf",
      bytes: 1,
      status: "queued",
    }),
  version_pages_version_fk: (tx, _own, other) =>
    tx.db
      .insert(schema.versionPages)
      .values({ versionId: other.versionId, userId: tx.userId, pageNo: 2, pageHash: "probe" }),
  version_chunks_version_fk: (tx, _own, other) =>
    tx.db.insert(schema.versionChunks).values({
      versionId: other.versionId,
      userId: tx.userId,
      ordinal: 1,
      contentHash: "probe",
      confidence: "high",
    }),
  messages_conversation_fk: (tx, _own, other) =>
    tx.db.insert(schema.messages).values({
      id: randomUUID(),
      conversationId: other.conversationId,
      userId: tx.userId,
      role: "user",
      content: "Probe",
      status: "complete",
    }),
  citations_message_fk: (tx, own, other) =>
    tx.db.insert(schema.citations).values(citation(tx, other.messageId, own.documentId)),
  citations_document_fk: (tx, own, other) =>
    tx.db.insert(schema.citations).values(citation(tx, own.messageId, other.documentId)),
};

const citation = (tx: UserTx, messageId: string, documentId: string) => ({
  id: randomUUID(),
  messageId,
  userId: tx.userId,
  n: 2,
  documentId,
  versionId: randomUUID(),
  contentHash: "probe",
  quote: "Probe",
  headingPath: [],
});
