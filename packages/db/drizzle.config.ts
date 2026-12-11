// drizzle-kit reads this to generate migrations from src/schema.ts: `pnpm --filter @doc-chat/db db:generate`.
// It needs no database. Hand-written SQL (row-level security and what drizzle-kit can't express) goes in a custom
// migration: `pnpm --filter @doc-chat/db exec drizzle-kit generate --custom --name <name>`.
import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/schema.ts",
  out: "./migrations",
});
