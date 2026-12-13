# Deploying Doc Chat (Render free plan + Cloudflare R2)

Hosted layout, all free, region Singapore ([design](superpowers/specs/2026-12-12-render-free-deploy-design.md)):
one Render web service `doc-chat` running the website, the API and the ingest worker in one process; Render Postgres 18
`doc-chat-db`; Render Key Value `doc-chat-kv`; and the private Cloudflare R2 bucket `doc-chat-files` (APAC).
`render.yaml` (a Render Blueprint) describes the three Render resources. Real secrets go into the Render dashboard and
nowhere else, never into git.

## 0. Things to know first

- **Free-plan limits.** The web service has 512 MB RAM and 0.1 CPU, sleeps after 15 minutes without traffic (the next visit
  waits about a minute), and may be restarted at any time. Free Postgres has 1 GB, no backups, and **expires 30 days after
  creation** (14 days' grace, then deleted). Key Value has 25 MB and keeps nothing across restarts (rate-limit windows, the
  answer cache and the day's spend counters start again at zero). A workspace without a card that goes over its free
  allowance (750 instance hours, 5 GB bandwidth, 500 build minutes a month) has its free services suspended until the next
  month ([free plan](https://render.com/docs/free)).
- **No pre-deploy command on free instances**, so the process does its own setup at boot, under one advisory lock (old and
  new instances overlap during a deploy): it creates or updates the database roles, migrates, checks the runtime role, then
  listens on Render's `PORT` (10000).
- **Database roles without passwords to copy.** Render gives the service the database's admin connection string
  (`DATABASE_URL`). At boot the process creates `app_migrator` (owns the schema, runs migrations, runs pg-boss) and
  `app_runtime` (serves requests; row-level security always applies) with the grants of `docker/postgres-init/10-roles.sql`,
  and sets their passwords to `HMAC-SHA256(ROLE_PASSWORD_SEED, role)`. Render generates `ROLE_PASSWORD_SEED` and
  `COOKIE_SECRET`. The process refuses to serve if the runtime role is a superuser, has BYPASSRLS, is a member of any
  role, or owns anything in `public`. If Render's admin user may not create roles, the first boot fails with "CREATE ROLE was
  refused..." in the logs: give the admin role CREATEROLE or create the two roles by hand (there is deliberately no silent single-role fallback).
- **Docker build.** Render builds the Dockerfile without a target, so its final stage is an alias for `DEPLOY_TARGET`,
  whose default is `render`; `render.yaml` also sets it, and Render passes service variables as build arguments
  ([Docker on Render](https://render.com/docs/docker)). Compose names its own targets and is unaffected.
- **Memory knobs** (`render.yaml`): `NODE_HEAP_MB=192` (the process heap), `PDF_HEAP_MB=160` (the parser thread's heap,
  for PDF, DOCX, TXT and MD), `INSPECT_HEAP_MB=128` and `INSPECT_CONCURRENCY=1` (the upload-inspection thread),
  `INGEST_CONCURRENCY=1`, `DB_POOL_MAX=5`. They were set without a local 512 MB measurement, to deploy sooner; watch
  the service's Metrics tab during the first ingests and lower them, or the file limits, if memory nears 512 MB.
- **Deadline knobs** (`render.yaml`): `INSPECT_TIMEOUT_MS=60000` and `INSPECT_WAIT_MS=25000` (the upload check; at
  0.1 CPU a 1.3 MB PDF takes about 25 s, so the 10 s default refused every PDF), `PDF_EXTRACT_MS=300000` and
  `PDF_RENDER_MS=90000` (the parser thread; a 114-page PDF's text takes about 52 s). A refused PDF logs `pdf_refused`
  with its timing: an `ms` near the deadline means the deadline, not the file, refused it.
- **The $5/day AI budget is not an environment variable.** It is fixed in code (`packages/shared/src/limits.ts`,
  `LIMITS.budget`), enforced by `packages/ai/src/spend-guard.ts`. Also set a spend cap in the Google AI Studio and Voyage
  dashboards as a second layer.
- **Langfuse tracing is optional.** The api and worker read `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY` and (optional)
  `LANGFUSE_BASE_URL` from the environment; with either key missing, tracing is off and nothing is sent. Traces hold
  counts, timings and ids, never document text or questions. If you use it, set the three on both `api` and `worker`.

## 1. Cloudflare R2 bucket (private)

1. The bucket exists: `doc-chat-files`, location APAC, created with Wrangler on 2026-12-12. It has no `r2.dev` URL and no
   custom domain; keep it that way. The account's other buckets are not used.
2. **API token (Ashok, dashboard).** R2, Manage API tokens, create an **Account API token** with **Object Read & Write**,
   applied to the bucket `doc-chat-files` only ([tokens](https://developers.cloudflare.com/r2/api/tokens/)). Copy the
   **Access Key ID** and **Secret Access Key** (shown once) straight into Render (section 2). The S3 endpoint is
   `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`.
3. **CORS (after the first deploy, with Wrangler).** The browser opens source PDFs straight from R2 with a signed
   link (range requests), so the app's origin needs GET and HEAD:
   `npx wrangler r2 bucket cors set doc-chat-files --file cors.json` with

```json
{
  "rules": [
    {
      "allowed": { "origins": ["https://<service>.onrender.com"], "methods": ["GET", "HEAD"], "headers": ["Range"] },
      "exposeHeaders": ["Content-Length", "Content-Range", "Accept-Ranges", "ETag"],
      "maxAgeSeconds": 3600
    }
  ]
}
```

## 1b. Voyage: opt out of data retention (before the first real upload)

Doc Chat sends document text to Voyage to embed and rerank it (spec §16). By default Voyage may store inputs and use them
to improve its models. For Voyage-hosted API endpoints you can opt out, which gives zero-day retention: inputs are
processed and discarded, and are not used for training
([Voyage FAQ](https://docs.voyageai.com/docs/faq)).

1. In the Voyage dashboard, add a payment method (the opt-out needs one) and sign in as an organization **Admin**.
2. Sidebar, Organization, **Terms of Service**. Scroll to the bottom and switch the slider from **Opted In** to
   **Opted Out**.
3. Create the API key in that same organization. The dashboard cannot undo the opt-out; opting back in needs an email to
   Voyage.

Voyage still keeps limited operational records (organization id, timestamps, model, usage, status, errors), never the
request inputs or outputs. Anything sent before the opt-out date can be deleted on request.

## 2. Create the Blueprint

1. Render dashboard, **New**, **Blueprint**. Connect the GitHub repo `ashok-2003/doc-chat` (grant Render access to that
   repo only) and pick the branch to deploy. Render reads `render.yaml` and lists `doc-chat`, `doc-chat-kv` and
   `doc-chat-db`.
2. Render asks for the five `sync: false` values. Ashok types them; nobody else handles them:
   `GEMINI_API_KEY`, `VOYAGE_API_KEY`, `S3_ENDPOINT` (`https://<ACCOUNT_ID>.r2.cloudflarestorage.com`),
   `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`.
3. Apply. The first deploy builds the image (several minutes), then boots: roles, migrations, then `/api/health` answers.
   In the service's Logs: "database roles ready", "migrations applied", then "listening"; no "Invalid or missing environment variables", no "Role bootstrap failed".
4. Note the service URL (`https://<service>.onrender.com`); then set the R2 CORS (section 1.3).

### Running on the free Gemini tier (`GEMINI_TIER=free`)

`render.yaml` sets `GEMINI_TIER=free` to run on Google's free Gemini tier and a Voyage
account without a card. Limits measured on AI Studio's rate-limit page (free tier): `gemini-3.8-flash` 5 requests a minute and
20 a day, `gemini-3.5-flash-lite` 15 a minute and 500 a day, `gemini-embedding-2` 100 a minute, 30K tokens a minute and
1,000 a day; the daily quotas reset at midnight Pacific time. Voyage without a card may allow as little as 3 requests and
10K tokens a minute. What the mode changes:

- Flash-Lite writes the answers and reads scanned pages, at minimal thinking (Flash takes 11 to 35 s to a first token and
  allows 20 answers a day). Usage is metered and spend is reserved at Flash-Lite prices.
- A per-minute or token-rate 429 is waited out (the api for about 8 s at most, the worker for up to 90 s a wait, about 6
  tries). A per-day quota is never retried: the question ends with the `ai_busy` error (HTTP 429, `Retry-After`; on an open
  answer stream, an error event with the same code) and a plain message. The api then refuses new questions with that 429
  until the quota opens again (08:00 UTC), without calling Google.
- A per-day quota during an ingest pauses the document like a spent reading budget (`waiting_budget`, searchable for the
  pages read so far) and resumes at 08:00 UTC.
- Embedding requests are capped at about 20K estimated tokens each, sent one after another.
- The web shows a notice near the upload area, because on the free tier Google may use uploaded content to improve its
  products.
- A Flash-Lite page read is cached apart from a Flash read (the parser version includes the model), so switching the tier
  re-reads pages rather than mixing them.

## 5. Smoke test

From a checkout, once (`pnpm install`, then `pnpm --filter @doc-chat/e2e exec playwright install chromium`):

```sh
BASE_URL=https://<service>.onrender.com pnpm e2e smoke
```

`BASE_URL` makes the run skip the local global setup (which clears a local Redis through docker compose) and target the
hosted site. The test loads `/`, uploads a one-page PDF (`e2e/fixtures/contract-1page.pdf`, one page read by Gemini, a few
cents), waits for Ready, asks "What is the notice period for termination?", expects the `[1]` citation, deletes the
document, and deletes anything it left behind even if a step fails. Expected: `1 passed`. Do not use `pnpm e2e -- smoke`
(the extra `--` makes Playwright run every spec). It creates one demo visitor, which counts toward the 20-new-visitors-per-hour
limit for your IP.

## 6. Post-deploy checks

1. **`AI_PROVIDER=gemini` in production.** No "Invalid or missing environment variables" in the logs. The image refuses
   `AI_PROVIDER=fake` when `NODE_ENV=production` (unit-tested).
2. **Client IP (`CLIENT_IP_HEADER=true-client-ip`).** Render does not document which header carries the client IP.
   Unset, the API keys its per-IP limits by the socket address, which is Render's proxy for every visitor, so all
   visitors share one 20-new-visitors-per-hour bucket. Probed on 2026-12-13: the Cloudflare edge answers a client-sent
   `CF-Connecting-IP` with error 1000 and does not pass its own on, so `cf-connecting-ip` fell back to the shared socket
   key; `true-client-ip` arrives, and forged values are replaced (24 requests with 24 forged values counted against one
   real address; the 429's `Retry-After` showed a new window, not the shared one). Re-run the probe after any platform
   change:
   1. Set `CLIENT_IP_HEADER` to the candidate and redeploy.
   2. From a fresh cookie jar send forged values and check they are ignored:
      `curl -sS -o /dev/null -H 'CF-Connecting-IP: 203.0.113.7' -H 'True-Client-IP: 203.0.113.7' -H 'X-Real-IP: 203.0.113.7' -H 'X-Forwarded-For: 203.0.113.8' https://<service>.onrender.com/api/documents`
      Without Key Value access, use the behaviour test: 22 cookie-less requests, each with a different forged value of the
      candidate header; pass if the 21st and 22nd get `429` (forged values did not get their own buckets).
   3. Keep the header only if it passes; otherwise leave it unset.
3. **Private bucket.** An unsigned `https://<ACCOUNT_ID>.r2.cloudflarestorage.com/doc-chat-files/<any key>` returns 403;
   a source PDF opened in the UI loads (signed link; a blank PDF usually means CORS).
4. **Cookie.** `dc_uid` is `Secure`, `HttpOnly`, `SameSite=Lax`.
5. **Streaming.** An answer streams token by token. Render's edge compresses responses; the answer stream is sent with
   `Cache-Control: no-cache, no-transform`. If answers arrive all at once, check that the edge is not buffering `text/event-stream`.

## 7. When the free database expires (30 days)

Render emails before deletion. Either upgrade it, or let it go and create a fresh free database named `doc-chat-db`
(Render, New, Postgres, free, Singapore, version 18), then on the web service set `DATABASE_URL` from the new database
and redeploy: the boot creates the roles and tables again. Documents and conversations from the old database are gone;
delete the bucket's objects too (`npx wrangler r2 object` or the dashboard) so no orphaned PDFs remain.

## Sources

Render (read 2026-12-12): [free plan](https://render.com/docs/free), [pricing](https://render.com/pricing),
[Blueprint spec](https://render.com/docs/blueprint-spec), [Docker](https://render.com/docs/docker),
[environment variables](https://render.com/docs/environment-variables), [Key Value](https://render.com/docs/key-value),
[health checks](https://render.com/docs/health-checks), [deploys](https://render.com/docs/deploys),
[Postgres extensions](https://render.com/docs/postgresql-extensions),
[creating and connecting](https://render.com/docs/postgresql-creating-connecting).
Cloudflare: [R2 API tokens](https://developers.cloudflare.com/r2/api/tokens/), [R2 CORS](https://developers.cloudflare.com/r2/buckets/cors/).
