CREATE TABLE "ai_usage" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"model" text NOT NULL,
	"input_tokens" integer NOT NULL,
	"output_tokens" integer NOT NULL,
	"cost_usd" numeric(12, 6) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "chunk_contents" (
	"user_id" uuid NOT NULL,
	"hash" text NOT NULL,
	"embed_model" text NOT NULL,
	"kind" text NOT NULL,
	"lang" text NOT NULL,
	"content" text NOT NULL,
	"prefix" text NOT NULL,
	"flagged" boolean NOT NULL,
	"embedding" halfvec(1536) NOT NULL,
	"tsv" "tsvector" GENERATED ALWAYS AS (CASE WHEN lang = 'en' THEN to_tsvector('english', prefix || ' ' || content) ELSE to_tsvector('simple', prefix || ' ' || content) END) STORED,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chunk_contents_user_id_hash_embed_model_pk" PRIMARY KEY("user_id","hash","embed_model"),
	CONSTRAINT "chunk_contents_kind_check" CHECK (kind IN ('text', 'table')),
	CONSTRAINT "chunk_contents_lang_check" CHECK (lang IN ('en', 'hi', 'mixed'))
);
--> statement-breakpoint
CREATE TABLE "citations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"message_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"n" integer NOT NULL,
	"document_id" uuid NOT NULL,
	"version_id" uuid NOT NULL,
	"content_hash" text NOT NULL,
	"quote" text NOT NULL,
	"page_start" integer,
	"page_end" integer,
	"heading_path" text[] NOT NULL
);
--> statement-breakpoint
CREATE TABLE "conversations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"title" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "conversations_id_user_id_unique" UNIQUE("id","user_id")
);
--> statement-breakpoint
CREATE TABLE "document_versions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"document_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"version_no" integer NOT NULL,
	"file_key" text NOT NULL,
	"file_name" text NOT NULL,
	"sha256" text NOT NULL,
	"mime" text NOT NULL,
	"bytes" bigint NOT NULL,
	"pages" integer,
	"status" text NOT NULL,
	"error" text,
	"stats" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"superseded_at" timestamp with time zone,
	CONSTRAINT "document_versions_id_user_id_unique" UNIQUE("id","user_id"),
	CONSTRAINT "document_versions_id_document_id_unique" UNIQUE("id","document_id"),
	CONSTRAINT "document_versions_document_version_no_unique" UNIQUE("document_id","version_no"),
	CONSTRAINT "document_versions_status_check" CHECK (status IN ('queued', 'reading', 'indexing', 'ready', 'failed', 'waiting_budget', 'needs_decision', 'superseded'))
);
--> statement-breakpoint
CREATE TABLE "documents" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"title" text NOT NULL,
	"active_version_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "documents_id_user_id_unique" UNIQUE("id","user_id")
);
--> statement-breakpoint
CREATE TABLE "messages" (
	"id" uuid PRIMARY KEY NOT NULL,
	"conversation_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"role" text NOT NULL,
	"content" text,
	"status" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "messages_id_user_id_unique" UNIQUE("id","user_id"),
	CONSTRAINT "messages_role_check" CHECK (role IN ('user', 'assistant'))
);
--> statement-breakpoint
CREATE TABLE "page_parses" (
	"user_id" uuid NOT NULL,
	"page_hash" text NOT NULL,
	"parser_version" text NOT NULL,
	"markdown" text NOT NULL,
	"confidence" text NOT NULL,
	"source" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "page_parses_user_id_page_hash_parser_version_pk" PRIMARY KEY("user_id","page_hash","parser_version"),
	CONSTRAINT "page_parses_confidence_check" CHECK (confidence IN ('high', 'low')),
	CONSTRAINT "page_parses_source_check" CHECK (source IN ('text_layer', 'ai'))
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "users_corpus" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"rev" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "version_chunks" (
	"version_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"ordinal" integer NOT NULL,
	"content_hash" text NOT NULL,
	"page_start" integer,
	"page_end" integer,
	"heading_path" text[] DEFAULT '{}' NOT NULL,
	"confidence" text NOT NULL,
	CONSTRAINT "version_chunks_version_id_ordinal_pk" PRIMARY KEY("version_id","ordinal")
);
--> statement-breakpoint
CREATE TABLE "version_pages" (
	"version_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"page_no" integer NOT NULL,
	"page_hash" text NOT NULL,
	CONSTRAINT "version_pages_version_id_page_no_pk" PRIMARY KEY("version_id","page_no")
);
--> statement-breakpoint
ALTER TABLE "citations" ADD CONSTRAINT "citations_message_fk" FOREIGN KEY ("message_id","user_id") REFERENCES "public"."messages"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "citations" ADD CONSTRAINT "citations_document_fk" FOREIGN KEY ("document_id","user_id") REFERENCES "public"."documents"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_versions" ADD CONSTRAINT "document_versions_document_fk" FOREIGN KEY ("document_id","user_id") REFERENCES "public"."documents"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_conversation_fk" FOREIGN KEY ("conversation_id","user_id") REFERENCES "public"."conversations"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users_corpus" ADD CONSTRAINT "users_corpus_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "version_chunks" ADD CONSTRAINT "version_chunks_version_fk" FOREIGN KEY ("version_id","user_id") REFERENCES "public"."document_versions"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "version_pages" ADD CONSTRAINT "version_pages_version_fk" FOREIGN KEY ("version_id","user_id") REFERENCES "public"."document_versions"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "chunk_contents_tsv_idx" ON "chunk_contents" USING gin ("tsv");--> statement-breakpoint
CREATE UNIQUE INDEX "document_versions_user_sha256_live_unique" ON "document_versions" USING btree ("user_id","sha256") WHERE status <> 'superseded';--> statement-breakpoint
CREATE INDEX "version_chunks_user_content_hash_idx" ON "version_chunks" USING btree ("user_id","content_hash");