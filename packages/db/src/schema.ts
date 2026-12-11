// The database tables (spec §9). Every table carries the owning user's id; row-level security on it is in
// migrations/*_rls.sql, with the parts drizzle-kit can't express (see that file).
import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  customType,
  foreignKey,
  halfvec,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/** The values of `VersionStatus` in @doc-chat/shared. */
const versionStatuses = [
  "queued",
  "reading",
  "indexing",
  "ready",
  "failed",
  "waiting_budget",
  "needs_decision",
  "superseded",
] as const;

const tsvector = customType<{ data: string }>({ dataType: () => "tsvector" });

const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

/** `column IN ('a', 'b')` for a CHECK constraint. */
const oneOf = (column: string, values: readonly string[]) =>
  sql.raw(`${column} IN (${values.map((value) => `'${value}'`).join(", ")})`);

export const users = pgTable("users", {
  id: uuid("id").primaryKey(),
  createdAt: createdAt(),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
});

/** The user's corpus revision: bumped on any upload, version switch or delete; part of every cache key. */
export const usersCorpus = pgTable("users_corpus", {
  userId: uuid("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  rev: bigint("rev", { mode: "number" }).notNull().default(0),
});

export const documents = pgTable(
  "documents",
  {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    // DEFERRABLE INITIALLY DEFERRED is added in rls.sql.
    activeVersionId: uuid("active_version_id"),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "documents_active_version_id_fk",
      columns: [t.activeVersionId],
      foreignColumns: [documentVersions.id],
    }).onDelete("set null"),
  ],
);

export const documentVersions = pgTable(
  "document_versions",
  {
    id: uuid("id").primaryKey(),
    // documents and document_versions point at each other, so one side needs its type spelled out.
    documentId: uuid("document_id")
      .notNull()
      .references((): AnyPgColumn => documents.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull(),
    versionNo: integer("version_no").notNull(),
    fileKey: text("file_key").notNull(),
    fileName: text("file_name").notNull(),
    sha256: text("sha256").notNull(),
    mime: text("mime").notNull(),
    bytes: bigint("bytes", { mode: "number" }).notNull(),
    pages: integer("pages"),
    status: text("status", { enum: versionStatuses }).notNull(),
    error: text("error"),
    stats: jsonb("stats").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: createdAt(),
    supersededAt: timestamp("superseded_at", { withTimezone: true }),
  },
  (t) => [
    check("document_versions_status_check", oneOf("status", versionStatuses)),
    unique("document_versions_document_version_no_unique").on(t.documentId, t.versionNo),
    // The same file can't be uploaded twice (as a document or a version) unless the earlier copy was replaced.
    uniqueIndex("document_versions_user_sha256_live_unique")
      .on(t.userId, t.sha256)
      .where(sql`status <> 'superseded'`),
  ],
);

/** Which page hashes each version uses: page-cache garbage collection and new-version matching. */
export const versionPages = pgTable(
  "version_pages",
  {
    versionId: uuid("version_id")
      .notNull()
      .references(() => documentVersions.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull(),
    pageNo: integer("page_no").notNull(),
    pageHash: text("page_hash").notNull(),
  },
  (t) => [primaryKey({ columns: [t.versionId, t.pageNo] })],
);

/** The page cache: one page's text, read once per user, page hash and parser version. */
export const pageParses = pgTable(
  "page_parses",
  {
    userId: uuid("user_id").notNull(),
    pageHash: text("page_hash").notNull(),
    parserVersion: text("parser_version").notNull(),
    markdown: text("markdown").notNull(),
    confidence: text("confidence", { enum: ["high", "low"] }).notNull(),
    source: text("source", { enum: ["text_layer", "ai"] }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.pageHash, t.parserVersion] }),
    check("page_parses_confidence_check", oneOf("confidence", ["high", "low"])),
    check("page_parses_source_check", oneOf("source", ["text_layer", "ai"])),
  ],
);

/** The chunk and embedding cache: one chunk's text and vector, per user, content hash and embedding model. */
export const chunkContents = pgTable(
  "chunk_contents",
  {
    userId: uuid("user_id").notNull(),
    hash: text("hash").notNull(),
    embedModel: text("embed_model").notNull(),
    kind: text("kind", { enum: ["text", "table"] }).notNull(),
    lang: text("lang", { enum: ["en", "hi", "mixed"] }).notNull(),
    content: text("content").notNull(),
    prefix: text("prefix").notNull(),
    flagged: boolean("flagged").notNull(),
    embedding: halfvec("embedding", { dimensions: 1536 }).notNull(),
    // English text is stemmed; Hindi and mixed text is matched word for word.
    tsv: tsvector("tsv").generatedAlwaysAs(
      sql`CASE WHEN lang = 'en' THEN to_tsvector('english', prefix || ' ' || content) ELSE to_tsvector('simple', prefix || ' ' || content) END`,
    ),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.hash, t.embedModel] }),
    check("chunk_contents_kind_check", oneOf("kind", ["text", "table"])),
    check("chunk_contents_lang_check", oneOf("lang", ["en", "hi", "mixed"])),
    index("chunk_contents_tsv_idx").using("gin", t.tsv),
  ],
);

/** A version's chunks, in order, pointing into chunk_contents by content hash. */
export const versionChunks = pgTable(
  "version_chunks",
  {
    versionId: uuid("version_id")
      .notNull()
      .references(() => documentVersions.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull(),
    ordinal: integer("ordinal").notNull(),
    contentHash: text("content_hash").notNull(),
    pageStart: integer("page_start"),
    pageEnd: integer("page_end"),
    headingPath: text("heading_path")
      .array()
      .notNull()
      .default(sql`'{}'`),
    confidence: text("confidence", { enum: ["high", "low"] }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.versionId, t.ordinal] }),
    index("version_chunks_user_content_hash_idx").on(t.userId, t.contentHash),
  ],
);

export const conversations = pgTable("conversations", {
  id: uuid("id").primaryKey(),
  userId: uuid("user_id").notNull(),
  title: text("title").notNull(),
  createdAt: createdAt(),
});

export const messages = pgTable(
  "messages",
  {
    id: uuid("id").primaryKey(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull(),
    role: text("role", { enum: ["user", "assistant"] }).notNull(),
    content: text("content"),
    status: text("status").notNull(),
    createdAt: createdAt(),
  },
  () => [check("messages_role_check", oneOf("role", ["user", "assistant"]))],
);

export const citations = pgTable("citations", {
  id: uuid("id").primaryKey(),
  messageId: uuid("message_id")
    .notNull()
    .references(() => messages.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull(),
  n: integer("n").notNull(),
  documentId: uuid("document_id")
    .notNull()
    .references(() => documents.id, { onDelete: "cascade" }),
  versionId: uuid("version_id").notNull(),
  contentHash: text("content_hash").notNull(),
  quote: text("quote").notNull(),
  pageStart: integer("page_start"),
  pageEnd: integer("page_end"),
  headingPath: text("heading_path").array().notNull(),
});

export const aiUsage = pgTable("ai_usage", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull(),
  kind: text("kind").notNull(),
  model: text("model").notNull(),
  inputTokens: integer("input_tokens").notNull(),
  outputTokens: integer("output_tokens").notNull(),
  costUsd: numeric("cost_usd", { precision: 12, scale: 6, mode: "number" }).notNull(),
  createdAt: createdAt(),
});
