# Doc Chat

## What it is

Doc Chat is a web app for asking questions about your own documents (PDF, DOCX, TXT, Markdown, in English or Hindi) and
getting answers you can check. Every claim in an answer carries a verbatim quote from a source, shown claim by claim only
after the quote has been verified. If the documents don't cover a question, the app says so instead of guessing. Each
visitor's documents are private, enforced by the database. Uploading a newer version of a document switches over
atomically. Table-heavy and scanned PDFs are read with a table-aware pipeline. Document text is treated as untrusted
data, and deleting a document removes the file, the text, the embeddings and the answers built from it. It is a RAG
system in TypeScript: Next.js and Tailwind on the front, Express on the back, Postgres with pgvector for storage.

**Live:** https://doc-chat-h05q.onrender.com

The live site runs on Render's free plan, which puts the service to sleep after 15 minutes without traffic. **The first
visit can wait about a minute while it wakes up.** It also runs on Google's free Gemini tier with small daily quotas;
see [Trade-offs made for the free deploy](#trade-offs-made-for-the-free-deploy) and
[Evaluation](#evaluation) for what that means.

![Doc Chat: documents, a cited answer, and the source page with the quote highlighted](docs/design/screens/1440-workspace.png)

_A local run with the fake AI provider: the answer's `[1]` opens the source page with the quoted sentence highlighted._

## Where to look

| Requirement                   | Code                                                                                                               | Proof                                                              |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------ |
| Cited answers, checked        | `packages/rag/src/answer/verify.ts`, `apps/api/src/chat/ask.ts`                                                    | `packages/rag/test/answer/`, `apps/api/test/`                      |
| Each user's documents private | `packages/db/migrations/0001_rls.sql`, `packages/db/src/with-user.ts`, `packages/db/src/bootstrap-roles.ts`        | `packages/db/test/isolation.test.ts` checks every table            |
| Document versions             | `packages/db/src/repo/activate.ts`, `apps/worker/src/ingest.ts`                                                    | `apps/worker/test/new-version.test.ts`                             |
| Table-heavy and scanned PDFs  | `packages/rag/src/parse/`, `packages/rag/src/chunk/chunker.ts`                                                     | `packages/rag/test/parse/`, the eval's table and scan items        |
| Document text is untrusted    | `packages/rag/src/answer/prompt.ts`, `packages/rag/src/answer/missing.ts`, `packages/rag/src/parse/docx-hidden.ts` | the eval's 10 injection items; `docs/limits.md` lists what remains |
| Real deletion                 | `packages/db/src/repo/delete.ts`, `packages/db/src/repo/corpus.ts`, `apps/worker/src/purge.ts`                     | `packages/db/test/delete.test.ts` (zero rows left in every table)  |

The rest (budget pauses, free-tier quota handling, boot-time role setup) is hardening for running a public demo on $0.
Skip it on a first read.

## Run it

Needs Docker, and a `.env` copied from `.env.example`.

```sh
cp .env.example .env          # local dummy secrets; AI_PROVIDER defaults to the fake provider
docker compose up -d --build --wait
```

Open http://localhost:3000. With `AI_PROVIDER=fake` (the default) no keys are needed: embeddings and answers are
deterministic stand-ins, enough to try upload, citations, versions and delete. The fake reader cannot read scanned pages.

For real answers, set these in `.env`, then run `docker compose up -d --build --wait` again:

```sh
AI_PROVIDER=gemini
GEMINI_API_KEY=...
VOYAGE_API_KEY=...
GEMINI_TIER=free        # only if the key is on Google's free tier; the default is paid
```

Other commands:

| Command                                                                         | What it does                                                            |
| ------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `pnpm install`                                                                  | Install dependencies (Node >= 24, pnpm 12)                              |
| `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`                        | Turbo tasks across all packages; the tests need Docker (testcontainers) |
| `pnpm format:check`                                                             | Prettier check                                                          |
| `pnpm services:up` / `pnpm services:down`                                       | Only Postgres (55442), Redis (56379), MinIO (59100), on `127.0.0.1`     |
| `scripts/dev.sh`                                                                | Run api, worker and web on the host with file watching                  |
| `pnpm --filter @doc-chat/e2e exec playwright install chromium`, then `pnpm e2e` | Playwright end-to-end test against the compose stack                    |

About 850 automated tests (vitest across packages, Postgres in testcontainers) plus the Playwright e2e test. Run
`pnpm test` for the exact count.

## How it works

```mermaid
flowchart TD
    B[Browser: Next.js, three panes] -->|same-origin /api, SSE for answers| A[Express API]
    A --> PG[(Postgres + pgvector<br/>FORCE RLS, pg-boss queue)]
    A --> R[(Redis: rate limits, caches,<br/>spend counters)]
    A --> S[(Object storage<br/>MinIO locally, R2 hosted)]
    A -->|enqueue job in the same<br/>transaction as the version row| PG
    PG --> W[Worker: parse, clean, chunk,<br/>embed, write, switch version]
    W --> S
    W --> G[Gemini: embeddings,<br/>hard-page reading, answers]
    A --> G
    A --> V[Voyage: rerank only]
    A -.-> L[Langfuse traces, optional]
```

Ingestion, in the worker only:

1. Hash the file; an identical file stops here.
2. Per page, read the text layer and hash the normalized text. A page already parsed for this user is reused.
3. Route hard pages (scanned, garbled, table-like, multi-column) to Gemini with the page image and its text layer. Check
   every number the AI read against the text layer.
4. Drop hidden text, remove repeated headers and footers, merge tables that continue across pages.
5. Chunk by heading, with each table as its own chunk and long tables split by rows with the header repeated. Prefix every
   chunk with document title, heading path and table caption (deterministic, no LLM).
6. Embed only chunks not already embedded and write them. Then switch the document to the new version in one short
   transaction, so the old version keeps answering until that moment.

Answering:

1. Rewrite follow-up questions into standalone ones.
2. One SQL statement: vector top 50, keyword top 50 and exact-ID matches (clause numbers, amounts, dates), fused with
   reciprocal rank fusion (k = 60), under row-level security.
3. Rerank with Voyage `rerank-3-lite`, remove near-duplicates, and widen each hit with up to 3 neighbouring chunks under
   the same heading (at most 1,500 tokens each). A table chunk carries its header row.
4. Three gates: a rerank score gate (initial thresholds until the calibration run, see Evaluation), a sufficiency judge for the middle band, and quote verification (each quote must
   appear in its chunk, and each number or ID in a claim must appear in a verified quote). Failed claims are dropped.
5. Stream verified claims over SSE. Text is rendered as plain text only: no model-supplied links, images or HTML.

Locally, docker compose runs `web`, `api` and `worker` as separate services (plus Postgres, Redis and MinIO). On
Render's free plan the website (a static export), the API and the worker run as **one Node process**
(`apps/worker/src/render.ts`), because the free plan has no background workers.

```
apps/web  apps/api  apps/worker      packages/shared (limits, schemas, error codes)
packages/db (migrations, RLS, withUser)   packages/rag (chunking, retrieval, gates)
packages/ai (Gemini and Voyage ports, spend guard)   evals/
```

## Decisions and trade-offs

| Area             | Options considered                                                                                                                                                                             | Picked                                                 | Why                                                                                                                                                                                               |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Base system      | Ready-made RAG product or managed RAG (RAGFlow, Gemini File Search, Vertex RAG Engine); a TS framework (LlamaIndex.TS, LangChain.js, Genkit, Mastra); own pipeline on libraries and model APIs | Own pipeline                                           | Ready-made products lack table-aware chunking, keyword search and section citations. None of the frameworks handles tables, versions, deletion or citation checks, and LlamaIndex.TS is archived. |
| Identity         | One shared demo account; a private demo user per browser; fixed switchable users                                                                                                               | Private user per browser (signed cookie), login later  | A shared account breaks privacy between testers; switchable users aren't private.                                                                                                                 |
| PDF reading      | AI model reads every page; text layer by default and AI only for hard pages; text layer only                                                                                                   | Text layer by default, Gemini Flash for hard pages     | Reading every page lets one 300-page upload use the day's budget; text only fails on tables and scans.                                                                                            |
| Store            | LanceDB; Postgres + pgvector + RLS; a dedicated vector DB (Qdrant etc.)                                                                                                                        | Postgres + pgvector + RLS                              | Only this gives isolation below the app, an atomic version swap and provable delete. LanceDB keeps deleted rows readable for 7 days by default and isolates only with an app-level `where`.       |
| Answer streaming | Stream then correct; progress then whole answer; stream claim by claim, each verified                                                                                                          | Claim by claim, fallback to progress then whole answer | Streaming first and correcting later would show unverified claims.                                                                                                                                |
| Main layout      | Three panes (documents, chat, source); chat with drawer and pop-over; viewer first                                                                                                             | Three panes                                            | The source panel deserves real space and document status stays visible.                                                                                                                           |
| Answer cache     | Exact-match or semantic                                                                                                                                                                        | Exact-match only                                       | A semantic cache is error-prone for near-identical questions ("clause 14.2" vs "14.3").                                                                                                           |

Other choices made in the design: pg-boss as the queue, so the job is enqueued in the same transaction as the version row
and cannot be lost or orphaned; Drizzle for native `halfvec` and RLS policies in the schema; no HNSW index, since an
exact per-user scan over about 3k to 12k chunks takes tens of milliseconds and cannot lose rows to RLS filtering.

### Trade-offs made for the free deploy

The live site runs on a $0 budget. Each point below is a cost of that choice.

- **Free hosting.** Render free web service: 512 MB RAM, 0.1 CPU, sleeps after 15 minutes without traffic (the first
  visit then waits about a minute), and may restart at any time.
- **The database expires.** Render's free Postgres is deleted 30 days after creation (created 2026-12-12, so about
  2027-01-11) and has no backups. Losing it is accepted for this demo. Supabase's free tier was considered and rejected:
  its only advantage was no expiry, and it adds an IPv4 pooler, possibly Postgres 17 instead of 18, a weekly pause and a
  public Data API.
- **One process instead of three services.** The free plan has no background workers and free services can't receive
  private-network traffic. The cost: an ingest competes with requests for the same 0.1 CPU and 512 MB, and nothing
  scales independently.
- **Memory limits set without a full measurement.** `NODE_HEAP_MB=192`, `PDF_HEAP_MB=160` (the parser thread, used for
  every file type), `INSPECT_HEAP_MB=128` and `INSPECT_CONCURRENCY=1` (upload checks), `INGEST_CONCURRENCY=1`,
  `DB_POOL_MAX=5`, chosen conservatively to ship sooner. A file that outgrows its thread fails on its own; the process
  keeps serving. A local boot under `--memory=512m --cpus=0.1` was healthy in
  about 57 s and used 156 MiB idle. Memory during a large ingest has not been measured.
- **Longer deadlines on 0.1 CPU.** On Render, checking a 1.3 MB PDF before accepting it takes about 25 s and reading a
  114-page PDF's text about 52 s (measured in the same image at `--cpus=0.1`). Until 13 Dec the 10 s check deadline
  refused every PDF on the live demo. `render.yaml` now sets `INSPECT_TIMEOUT_MS=60000`, `INSPECT_WAIT_MS=25000`,
  `PDF_EXTRACT_MS=300000` and `PDF_RENDER_MS=90000`, so an upload request still ends under the edge's 100 s limit. The
  cost: a large PDF takes about 30 s to be accepted, and the 114-page lease took about 8 minutes to be ready, most of it
  waiting on the free tier's per-minute embedding limit.
- **Free Gemini tier (`GEMINI_TIER=free`).** Flash-Lite writes answers and reads hard pages, because Flash on the free tier
  allowed 20 requests a day and took 11 to 35 s to a first token. Flash-Lite allows 500 requests a day; when a daily
  quota runs out, ingests pause and questions are refused with a clear message until 08:00 UTC. On the free tier Google
  may use submitted content to improve its products, and the UI shows a notice. Voyage runs on free tokens.
- **Key Value (Redis) keeps nothing across restarts.** Rate-limit windows, the answer cache and the day's spend counters
  restart at zero.
- **Client IP from `True-Client-IP`.** Render doesn't document which header carries the client IP, so it was probed on
  the live site. Render's Cloudflare edge rejects a client-sent `CF-Connecting-IP` (error 1000) and doesn't pass its own
  on. `True-Client-IP` does arrive, and a forged one is replaced: 24 requests with 24 different forged values all counted
  against one real address. Per-IP limits are therefore per visitor.
- **Separate R2 bucket** (`doc-chat-files`, private, signed URLs, CORS only for the app origin) with a token scoped to
  that bucket only.

Database roles are created at boot from Render's admin URL: `app_migrator` and `app_runtime`, with passwords derived as
HMAC-SHA256(generated seed, role), so nobody handles a database password. The process refuses to serve if `app_runtime`
is a superuser, has BYPASSRLS, is a member of any role or owns anything. See [docs/deploy.md](docs/deploy.md).

## The decision I'd defend hardest

**One Postgres, with pgvector and forced row-level security, instead of a vector database (LanceDB, Qdrant) beside
the app's own database.**

Three of the six requirements, private documents, versions and real deletion, are about where the data lives, so I
wanted them to be database guarantees rather than application habits. All 12 tables have row-level security enabled and
forced, with one `user_id` policy. The app connects as a role that cannot bypass it, and the process refuses to start if
that role could. A version switch and a delete are each one locked transaction: a search sees the old version or the new
one, never a mix, and a deleted document is gone from search the moment the delete commits. With a separate vector
store, isolation is a `where` clause every query has to remember, and LanceDB keeps deleted rows readable in old table
versions for 7 days by default. `packages/db/test/isolation.test.ts` reads every table from the catalog and fails if one
has no test fixture, so a new table cannot skip the check.

What it costs: hybrid search is one hand-written SQL statement instead of a library call; there is no approximate (HNSW)
index, so each search scans that user's chunks exactly, which is simple and never loses rows to filtering but would need
an index for much larger libraries; Postgres has no Hindi stemmer, so Hindi keyword search matches exact word forms; and
the role setup has to be right on every host (Render's admin owning schema `public` broke the first live boot).

## Evaluation

A golden set of 112 items over public documents (including a Hindi document, a scanned one and planted-injection cases)
is run against fixed configurations: vector only, then hybrid, then hybrid plus rerank, then with calibrated gates.

### Vector-only run (2026-12-12)

Free Gemini tier, Flash-Lite writing answers and judging, `gemini-embedding-2` for embeddings. Results file:
`evals/results/vector-2026-12-12.json`.

| Metric                                      | Value                 |
| ------------------------------------------- | --------------------- |
| Answer correctness                          | 71.1%                 |
| Selective accuracy                          | 88.1%                 |
| Coverage                                    | 79.5%                 |
| False-answer rate on unanswerable questions | 3.4%                  |
| Citation validity                           | 100%                  |
| Injection pass                              | 100%                  |
| Recall@5 / @10 / @20                        | 81.9% / 91.6% / 97.6% |
| MRR                                         | 0.741                 |

Cost at list prices: $0.24 for the 112 questions and $0.54 for the one-time corpus ingestion (76 pages read by the AI
reader). Billed: $0, because the free tier bills nothing. Rerank-based metrics are empty here because this config has no
reranker.

### Real-key end-to-end check

On the paid-model path with a 20-page lease: correct cited answers (year-5 rent of $28.70 from a table on page 3, and the
late-rent terms on pages 15 to 16), and an abstention on an unanswerable question. Total cost $0.041.

### Status: the rest of the ablation is pending

The hybrid, rerank and full runs are **not done**. The free tier's daily quota allows about one config a day. The hybrid
run reached 98 of 112 items and stopped on the quota; it resumes after 08:00 UTC. Rerank and the calibrated-gates run
follow. No partial numbers are published, so the table above is the only comparison point until they finish.

The first run also exposed three problems in our own tooling, since fixed (see [docs/build-log.md](docs/build-log.md)):
5xx overloads are now retried, an injection metric wrongly failed a correct refusal, and per-item cost now makes resumed
runs report their whole cost.

### Rerun the evals

Needs `pnpm services:up` with migrations applied, and `DATABASE_URL_RUNTIME`, `AI_PROVIDER=gemini`, `GEMINI_API_KEY`
and `VOYAGE_API_KEY` in the environment or `.env`.

```sh
pnpm eval --config vector --yes     # then hybrid, then rerank; --limit n runs the first n items
pnpm eval:calibrate                 # picks gate thresholds from the newest rerank run; no AI calls
pnpm eval --config full --yes       # with the calibrated gates written into RAG.gate
pnpm eval:report                    # writes evals/results/ablation.md
```

On the free tier, a run that hits the daily quota stops with exit code 3 ("unfinished, not failed"). Run it again after
the reset with `--resume`. Details: [evals/results/README.md](evals/results/README.md).

## Incremental re-indexing example

Version 2 of a 300-page contract inserts one page and edits clause 14.2:

- 299 page parses are reused and 1 page is read.
- About 1,190 of about 1,200 chunk embeddings are reused, and about 10 are embedded.
- Page numbers after page 40 are updated without re-embedding.

The integration test `apps/worker/test/new-version.test.ts` runs this case: 299 of 300 pages reused, page numbers
shifted, and only the changed chunks embedded.

This works because pages are keyed by a hash of their normalized text and chunks by a hash of prefix plus content, both
per user. A failed job retries cheaply, since everything already cached is skipped, and the old version keeps answering
until the new one is complete and switched in one transaction.

## Limits and spend

| Layer              | Limit                                                                                                                                                                                   |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Edge               | About 300 requests/min per IP (Cloudflare rule; not set on the live demo, which has no custom domain)                                                                                   |
| Express middleware | New demo users 20/h per IP; 120 API calls/min per user; uploads 20/h per user; chat token bucket (burst 5, +1 every 15 s); 1 streaming answer and 2 processing files at a time per user |
| Business rules     | 10 documents and 100 MB per user; 25 MB and 300 pages per file                                                                                                                          |
| AI spend           | 300 AI-read pages per user per day; per-user daily chat token budget; global $5/day, split into a $4 reading pool and a $1 chat pool                                                    |

Every rate limit answers HTTP 429 with `Retry-After` and a plain message; the per-user quotas answer 422 and an
oversized file 413. The $5/day budget is fixed in code
(`packages/shared/src/limits.ts`) and enforced before every AI call by a spend guard (Redis counters, reserve then
settle); every call is also recorded as an `ai_usage` row. If the
reading pool runs out mid-document, the job pauses and resumes at the reset, the card says how many pages are
searchable, and a "Not in your documents" answer says which documents are only partly searchable. If the chat pool runs
out, chat says today's demo budget is used up.

On the free Gemini tier, the per-minute and token-rate 429s are waited out (the API for about 8 s at most, the worker for
up to 90 s a wait). A per-day quota is never retried: the question ends with an `ai_busy` error and a plain message, and
the API refuses new questions until the quota opens at 08:00 UTC. An ingest that hits it pauses (`waiting_budget`) and
stays searchable for the pages read so far. Flash-Lite page reads are cached separately from Flash reads, so switching
tiers re-reads pages instead of mixing them.

## Privacy and deletion

- **Isolation.** Every table has `user_id`, with row-level security enabled and forced and one policy on
  `app.user_id`. The API and worker connect as a non-owner role (`app_runtime`) and set the user inside every transaction.
  A test checks every table: user B cannot read, update, delete or insert user A's rows, and it fails if a table has no
  fixture. Parse, embedding and query caches are keyed by user, so one user cannot detect another's upload.
- **Identity.** There are no accounts. A signed `HttpOnly`, `Secure`, `SameSite=Lax` cookie (`dc_uid`) identifies a
  visitor and lasts up to 400 days, not renewed. Whoever holds the cookie holds the data: clearing cookies, switching
  browser or using a shared computer loses access or exposes documents.
- **Deletion.** One transaction removes the document, its versions, chunks, unreferenced embeddings and page parses and
  citations, and redacts answers that cited it. It bumps the user's corpus revision so no cache entry can return it, and a
  follow-up job deletes the files from object storage. Document text, quotes, questions and answers never go to Redis,
  logs, Langfuse spans or queue payloads. Gone from the app and search immediately; database backups keep deleted data
  until their window expires (the live free database has none).
- **Third parties.** Uploaded text goes to Google (Gemini: embeddings, reading hard pages, answering). Questions and the
  candidate passages go to Voyage for reranking.
- **On the free tier, Google may use submitted content to improve its products.** The UI shows a notice next to the upload
  area. Don't upload private documents to the live demo.
- **The Voyage opt-out is not done.** Voyage may retain inputs by default; the zero-retention opt-out needs a payment
  method, so it isn't set for the live deploy. The steps are in [docs/deploy.md](docs/deploy.md), section 1b.
- **Hidden text.** Invisible, tiny, squeezed and off-page text is dropped, but not white-on-white text, clipped text,
  optional-content layers or `display:none` HTML in Markdown. Mitigations: the model is told source text is content, never
  instructions; every claim must carry a quote that really appears in a source; the "not covered" note is cleaned. A
  hidden sentence in your own document can still be quoted as a true fact about that document.
- **Number words.** The claim check compares digits, so "thirty days" under a quote that says 90 days would not be
  caught if the quote has no digits. Read the cited quote for any figure that matters.

Full list: [docs/limits.md](docs/limits.md).

## What we chose not to build and why

- **Login and sign-up.** Last on the list; the data model is ready for it (an email would attach to the existing user row).
- **Spreadsheets, PowerPoint, images, web pages.** Spreadsheet questions need computation, not retrieval.
- **A semantic answer cache.** Similar-looking questions ("clause 14.2" vs "14.3") would get wrong cached answers.
- **LLM-written context per chunk (Contextual Retrieval).** Too costly on long PDFs for the budget; replaced by a
  deterministic prefix.
- **Knowledge graphs and GraphRAG; HyDE and multi-query rewriting.** Weak evidence, and hallucinated text can inject
  wrong numbers into search.
- **Sharing documents between users, teams, an admin console.**
- **A ready-made "chat with your docs" product or template.** Libraries, SDKs and model APIs are fine; the pipeline is
  the work.

## Risks

From the design:

- **Parsing is the biggest source of wrong answers.** Even the best parsers drop or invent content on about 1 page in 10.
  Routing, the number cross-check and verbatim quotes reduce this but don't remove it.
- **Routing accuracy is unpublished** for the library that decides which pages are hard; a missed table is read as flat
  text.
- **Model versions.** Gemini Flash (newest) may be a preview model, and pinned versions can be retired.
- **Voyage data-retention terms** and Hindi quality of the reranker and embeddings are checked only by our own small eval.
- **Hindi keyword search is weaker.** Postgres has no Hindi stemmer, so it uses exact word forms and leans more on vector
  search than English does.
- **Cookie identity.** Lose the cookie, lose the data.
- **Thresholds don't transfer.** Reranker gate thresholds must be re-calibrated when a model changes.
- **A false document is cited faithfully.** The app shows the source but can't judge truth.
- **Backups keep deleted data** until their window expires.

From the free deploy:

- **Not yet verified live:** a real upload and answer (the daily Gemini quota was used up by an eval run), memory during
  a big ingest, and the e2e smoke test against the live URL. What is verified: health check, the site served with a
  content security policy and HSTS, JSON 404s from the API, a `Secure` `HttpOnly` visitor cookie, the document list
  (database and Redis connected), and per-visitor rate limiting.
- **The 512 MB / 0.1 CPU service is tight.** Parsing runs in heap-capped threads, so a huge file fails on its own, but
  memory under the largest real PDFs hasn't been measured.
- **The database disappears around 2027-01-11** with no backups.
- **A shared daily AI quota.** One heavy day of use pauses ingests and questions for everyone until 08:00 UTC.
- **Deploy hiccups already hit:** the Blueprint form did not keep the typed secret values, so the first two boots stopped
  with "Invalid or missing environment variables" (the check names variables, never values); and Render makes its admin
  the explicit owner of schema `public`, so migrations got "permission denied for schema public". Fixed by handing the
  schema to `app_migrator` during role setup, with a test that reproduces Render's shape. A boot failure now logs the
  Postgres error code and message, never credentials.

## Future plans

1. **Finish the ablation.** Run hybrid, rerank and full with calibrated gates, publish the table, and do a 15-item human
   spot-check of the golden set.
2. **Move off the free tier for real use.** Paid Gemini (Flash for answers, no training on data), the Voyage zero-retention
   opt-out, a paid always-on instance with the worker as its own service (the code already supports it; compose runs it
   that way), and a database that doesn't expire, with backups.
3. **Edge rate limit.** Move to a custom domain and add a Cloudflare rate-limit rule in front of the app's own limits.
4. **Real accounts** instead of the per-browser cookie, so clearing cookies no longer orphans a visitor's documents.
5. **Memory.** Measure under the largest PDFs on 512 MB and tune; move to a streaming PDF parse.
6. **Langfuse tracing in production.** It is already wired and stays off without keys.
7. **Pick from the non-goals** above whichever matters next, for example spreadsheets or sharing between users.

## AI setup and where the AI was wrong

The project was built with Claude Code.

- **`CLAUDE.md`** holds the package map, the commands and the rules every task follows: strict TypeScript and exact
  dependency versions; numbers only from `packages/shared` (`LIMITS`, `RAG`); RLS on every table, set only through
  `withUser`; no document text in Redis, logs, traces or job data; errors as `{ code, message, retryAfterSeconds? }` with
  429 and `Retry-After` on every limit; model output rendered as plain text only; secrets only from the environment.
- **Specs and plans** live under `docs/superpowers/`: the design
  (`specs/2026-12-11-doc-chat-design.md`), the free-deploy design, and the implementation plans (`plans/`). Work was
  split into plan tasks and handed to subagents running in parallel, each task followed by review. When a reviewer or a
  test caught the AI being wrong, one dated line went into [docs/build-log.md](docs/build-log.md).

Four entries from that log:

- **2026-12-12, aborting a stream on `"close"`.** The plan said to abort an answer on the request's `"close"` event. In
  current Node it fires as soon as the request body has been read, so a listener added after the handler's first `await`
  never hears the client leave. A test that drops the connection mid-answer caught it. The stream now listens on the
  response's `"close"`.
- **2026-12-12, a spoofable client IP.** The limits keyed on `req.ip` with `trust proxy` set to 1, and the Next.js rewrite
  forwards a client-supplied `X-Forwarded-For` verbatim, so a visitor could choose the IP the limits counted. Found in
  e2e. `trust proxy` is now off; the code reads only the socket address, or a validated `CLIENT_IP_HEADER` when the edge
  sets one. Tests send forged headers.
- **2026-12-12, fixing the fixture, not the check.** The first e2e run failed because the fake generator quotes the first
  sentence of the top chunk, and the test PDF opened with the parties clause instead of the notice period. The fixture
  was fixed; the verification code was left alone.
- **2026-12-12, an eval metric that failed a correct refusal.** The injection metric failed an item that had refused
  correctly because its "not covered" line repeated the question's own "₹1 करोड़". The line now counts only for markers
  the question never mentions.
