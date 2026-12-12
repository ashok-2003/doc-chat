# Doc Chat

TypeScript RAG web app: upload documents, ask questions, get answers with verified quotes. Read the spec
(`docs/superpowers/specs/2026-12-11-doc-chat-design.md`) and the plan (`docs/superpowers/plans/2026-12-12-doc-chat.md`) before a task.

## Package map

- `apps/web` Next.js UI (`@doc-chat/web`) · `apps/api` Express API (port 4000) · `apps/worker` pg-boss ingest worker
- `packages/shared` LIMITS, RAG constants, error codes, DTOs, SSE types · `packages/db` migrations, `withUser`, queries
- `packages/rag` chunking, retrieval, answer gate · `packages/ai` provider ports (Gemini, Voyage), spend guard
- `evals` retrieval and answer evals. All packages are `@doc-chat/<name>`.

## Commands

`pnpm install` · `pnpm build | typecheck | lint | test` (turbo) · `pnpm format:check`
`pnpm services:up` / `services:down`: Postgres 55442, Redis 56379, MinIO 59100 (console 59101), all on 127.0.0.1. Copy `.env.example` to `.env`.
`docker compose up -d --build --wait` runs the whole app (migrate, api, worker, web) at http://localhost:3000 with `AI_PROVIDER=fake`; `pnpm e2e` runs the Playwright test against it (first time: `pnpm --filter @doc-chat/e2e exec playwright install chromium`); `scripts/dev.sh` runs api, worker and web on the host with file watching.

## Rules (short form of the plan's Global Constraints)

- TypeScript `strict`, ESM, Node >=24, pnpm 12. Exact dependency versions (no `^`/`~`); shared tools via the `catalog:`.
  Install scripts only via `allowBuilds` in `pnpm-workspace.yaml`.
- Numbers from `packages/shared` `LIMITS` and `RAG`; no literal copies elsewhere.
- Every `public` table has `user_id`, RLS ENABLED and FORCED, policy `user_isolation` on
  `user_id = current_setting('app.user_id', true)::uuid`. API and worker connect as `app_runtime`. Set the user only with
  `set_config('app.user_id', $1, true)` inside a transaction (`withUser`).
- Document text, quotes, questions and answers never go to Redis (use SHA-256 keys), logs, Langfuse spans or pg-boss job data
  (ids only).
- AI: Gemini paid tier by default (`GEMINI_TIER=free` runs the live demo on the free tier), through `packages/ai` ports; page reading at temperature 0; every call writes an `ai_usage` row
  and passes the spend guard.
- API errors are `{ code, message, retryAfterSeconds? }`; every limit answers 429 with `Retry-After`; messages are plain
  sentences for non-technical readers.
- Render model output as plain text only: no Markdown/HTML, no model-supplied links or images.
- UI: canvas `#fffdf9`, surface `#f5f4f0`, hairline `#e6e3dc`, ink `#1a1a1a`; action blue `#2563eb` is the only interactive
  colour; violet `#6a4bbd` marks AI output; red/amber/green only as a dot plus a word; EB Garamond titles, Figtree body,
  IBM Plex Mono numbers; works at 360 px; product name only via `APP_NAME`.
- Secrets only from env; `.env.example` lists every variable. Commits end with
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. No file mentions any current employer.
- When a reviewer catches the AI being wrong, add one dated line to `docs/build-log.md`.
