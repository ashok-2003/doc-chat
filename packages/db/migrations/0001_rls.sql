-- Hand-written: what drizzle-kit can't express from src/schema.ts.
--
-- Row-level security (spec §6): every table is ENABLED and FORCED (so the owner, app_migrator, is held to it too) and has
-- one policy, user_isolation, for every command: a row is visible and writable only inside withUser() for its user,
-- which sets app.user_id with set_config(..., true) for one transaction. With no user set, nothing matches.
-- A new table needs the same three statements here (in its own migration) and a fixture in test/fixtures.ts.

ALTER TABLE "users" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "users" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY user_isolation ON "users"
  USING (id = current_setting('app.user_id', true)::uuid)
  WITH CHECK (id = current_setting('app.user_id', true)::uuid);--> statement-breakpoint

ALTER TABLE "users_corpus" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "users_corpus" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY user_isolation ON "users_corpus"
  USING (user_id = current_setting('app.user_id', true)::uuid)
  WITH CHECK (user_id = current_setting('app.user_id', true)::uuid);--> statement-breakpoint

ALTER TABLE "documents" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "documents" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY user_isolation ON "documents"
  USING (user_id = current_setting('app.user_id', true)::uuid)
  WITH CHECK (user_id = current_setting('app.user_id', true)::uuid);--> statement-breakpoint

ALTER TABLE "document_versions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "document_versions" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY user_isolation ON "document_versions"
  USING (user_id = current_setting('app.user_id', true)::uuid)
  WITH CHECK (user_id = current_setting('app.user_id', true)::uuid);--> statement-breakpoint

ALTER TABLE "version_pages" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "version_pages" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY user_isolation ON "version_pages"
  USING (user_id = current_setting('app.user_id', true)::uuid)
  WITH CHECK (user_id = current_setting('app.user_id', true)::uuid);--> statement-breakpoint

ALTER TABLE "page_parses" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "page_parses" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY user_isolation ON "page_parses"
  USING (user_id = current_setting('app.user_id', true)::uuid)
  WITH CHECK (user_id = current_setting('app.user_id', true)::uuid);--> statement-breakpoint

ALTER TABLE "chunk_contents" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "chunk_contents" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY user_isolation ON "chunk_contents"
  USING (user_id = current_setting('app.user_id', true)::uuid)
  WITH CHECK (user_id = current_setting('app.user_id', true)::uuid);--> statement-breakpoint

ALTER TABLE "version_chunks" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "version_chunks" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY user_isolation ON "version_chunks"
  USING (user_id = current_setting('app.user_id', true)::uuid)
  WITH CHECK (user_id = current_setting('app.user_id', true)::uuid);--> statement-breakpoint

ALTER TABLE "conversations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "conversations" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY user_isolation ON "conversations"
  USING (user_id = current_setting('app.user_id', true)::uuid)
  WITH CHECK (user_id = current_setting('app.user_id', true)::uuid);--> statement-breakpoint

ALTER TABLE "messages" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "messages" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY user_isolation ON "messages"
  USING (user_id = current_setting('app.user_id', true)::uuid)
  WITH CHECK (user_id = current_setting('app.user_id', true)::uuid);--> statement-breakpoint

ALTER TABLE "citations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "citations" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY user_isolation ON "citations"
  USING (user_id = current_setting('app.user_id', true)::uuid)
  WITH CHECK (user_id = current_setting('app.user_id', true)::uuid);--> statement-breakpoint

ALTER TABLE "ai_usage" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "ai_usage" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY user_isolation ON "ai_usage"
  USING (user_id = current_setting('app.user_id', true)::uuid)
  WITH CHECK (user_id = current_setting('app.user_id', true)::uuid);--> statement-breakpoint


-- A document's active version is one of its own versions: (active_version_id, id) must match a version's
-- (id, document_id), so it also belongs to the same user. Deleting that version clears active_version_id only (the
-- column list; plain SET NULL would also null the document's id). A document and its first version are inserted in
-- one transaction, each naming the other, so the check waits for COMMIT.
ALTER TABLE "documents" ADD CONSTRAINT "documents_active_version_fk"
  FOREIGN KEY ("active_version_id", "id") REFERENCES "document_versions" ("id", "document_id")
  ON DELETE SET NULL ("active_version_id") DEFERRABLE INITIALLY DEFERRED;
