// One isolation fixture per public table. isolation.test.ts inserts user A's rows with these, in this order (parents
// first, in one transaction), runs its checks on every table, and fails if a public table has no fixture here: add one
// whenever you add a table.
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
