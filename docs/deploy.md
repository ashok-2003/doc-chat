# Deploying Doc Chat (Railway + Cloudflare R2)

Hosted layout: Railway services `web`, `api`, `worker`, `Postgres` and `Redis`, plus a private Cloudflare R2 bucket.
Only `web` has a public address. `api` and `worker` are reached over Railway's private network. Do the steps in order.
Everything here is a placeholder (`<...>`): real values go into Railway's Variables tab and nowhere else, never into git.

## 0. Things to know first

- **Railway cannot pick a Dockerfile target.** Its config has no target key
  ([config reference](https://docs.railway.com/config-as-code/reference), and Railway staff say "we don't support that at
  this time" in [this thread](https://station.railway.com/questions/how-can-i-specific-target-for-dockerfile-24307849)).
  So the Dockerfile ends with a `deploy` stage that is an alias for the stage named by the build argument
  `DEPLOY_TARGET`. Each service sets the service variable `DEPLOY_TARGET=api|worker|web`; Railway passes service
  variables to the build as build arguments ([Dockerfiles](https://docs.railway.com/builds/dockerfiles)). Compose still
  names its own targets and ignores `deploy`. If the first build ignores the variable (the log shows the web image
  building for the api), the fallback is a one-line Dockerfile per service; tell Claude.
- **Config as code is deprecated by Railway.** `railway/{api,worker,web}.json` use the documented keys, but the reference
  page says Config as Code is deprecated in favour of Infrastructure as Code and gives a cut-off of 1 Jan 2027 for existing
  files; another page says 1 Dec 2026, so the date is unclear. If a service ignores its file, enter the same values in
  the service's Settings tab by hand (each file is only: Dockerfile builder, start command, health check, restart policy,
  pre-deploy command). The values are listed in section 5.
- **Private networking only works at runtime, not at build** ([private networking](https://docs.railway.com/networking/private-networking/how-it-works)).
  Environments created after 16 Oct 2025 resolve `*.railway.internal` to both IPv4 and IPv6; older ones to IPv6 only. Create
  a new project and check Settings that it is not a legacy environment. The web start command binds `::` (both families), and
  the api's `app.listen(port)` already does.
- **The `$5/day` AI budget is not an environment variable.** It is fixed in code (`packages/shared/src/limits.ts`,
  `LIMITS.budget`: $4 reading pool, $1 chat pool, enforced by `packages/ai/src/spend-guard.ts`). Nothing to set. To change
  it, change the constants and redeploy. Also set a spend cap in the Google AI Studio / Voyage dashboards as a second layer.
- **Langfuse tracing is optional.** The api and worker read `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY` and (optional)
  `LANGFUSE_BASE_URL` from the environment; with either key missing, tracing is off and nothing is sent. Traces hold
  counts, timings and ids, never document text or questions. If you use it, set the three on both `api` and `worker`.

## 1. Cloudflare R2 bucket (private)

1. Cloudflare dashboard, R2 object storage, create a bucket named `<bucket>` (keep it private: do not enable the `r2.dev`
   public URL or a custom domain).
2. R2 Overview, Account Details, API Tokens, create an **Account API token** with **Object Read & Write**, scoped to
   `<bucket>` only ([tokens](https://developers.cloudflare.com/r2/api/tokens/)). Copy the **Access Key ID** and **Secret
   Access Key** now; the secret is shown once. Also note your **Account ID**.
3. Bucket, Settings, CORS policy, JSON tab ([CORS](https://developers.cloudflare.com/r2/buckets/cors/)). The browser opens
   source PDFs straight from R2 with a signed link (react-pdf, which uses range requests), so the web origin needs GET:

```json
[
  {
    "AllowedOrigins": ["https://<web-domain>"],
    "AllowedMethods": ["GET", "HEAD"],
    "AllowedHeaders": ["Range"],
    "ExposeHeaders": ["Content-Length", "Content-Range", "Accept-Ranges", "ETag"],
    "MaxAgeSeconds": 3600
  }
]
```

`<web-domain>` is the final public address of the `web` service (step 4). No path, no trailing slash. Add the
`*.up.railway.app` address too if you test on it before the custom domain exists. 4. Values the services need:

- `S3_ENDPOINT` = `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`
- `S3_REGION` = `auto` (required by the SDK, ignored by R2)
- `S3_BUCKET` = `<bucket>`
- `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` = the token from step 2
- `S3_PUBLIC_ENDPOINT`: leave **unset**. The browser reaches R2 at the same address as the api, and presigned URLs only
  work on the S3 domain, not on a custom domain
  ([presigned URLs](https://developers.cloudflare.com/r2/api/s3/presigned-urls/)). The app signs path-style
  (`forcePathStyle`), which R2 accepts. The **web** service is different: set `S3_PUBLIC_ENDPOINT` there to the same
  value as `S3_ENDPOINT`, because the web image builds its Content-Security-Policy from it (`connect-src`, so the
  browser may fetch signed PDFs). It is read at build time like `API_URL`; changing it needs a rebuild.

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

## 2. Railway project and the five services

1. New project (new environment, see section 0). In it:
   - **Postgres**: Add, Database, PostgreSQL. Railway's Postgres image ships pgvector
     ([PostgreSQL](https://docs.railway.com/databases/postgresql)); step 3 enables it.
   - **Redis**: Add, Database, Redis. Service name must be `Redis`; the Postgres one `Postgres` (the variable references
     below use those names).
2. Add three services from this GitHub repo (Ashok connects the repo; nothing in this checklist needs it public): `api`,
   `worker`, `web` (use exactly these names; `api` appears in `API_URL`). For each, Settings:
   - Config file path: `/railway/api.json`, `/railway/worker.json`, `/railway/web.json`
     (the file path does not follow a root directory, so give it from the repo root;
     [monorepo](https://docs.railway.com/deployments/monorepo)).
   - Do **not** generate a public domain for `api` or `worker`.
3. Do not deploy yet: the first deploys fail until the variables and the roles exist.

## 3. Database roles (one-off, from your laptop)

The app uses two roles, as locally: `app_migrator` (owns the schema, runs migrations) and `app_runtime` (api and worker;
row-level security always applies). `scripts/bootstrap-hosted-roles.ts` creates them, grants exactly what
`docker/postgres-init/10-roles.sql` grants, and enables `vector`. It is idempotent: a role that exists keeps its
password (use `--rotate-passwords` to change it), and it never prints passwords.

1. Postgres service, Settings, Networking, **Public Access** (creates a TCP proxy and fills `DATABASE_PUBLIC_URL`).
2. In a terminal (typed with `read -s` so nothing lands in shell history):

```sh
read -rs "?Admin URL: " ADMIN_DATABASE_URL        # zsh; paste DATABASE_PUBLIC_URL from the Postgres Variables tab
export ADMIN_DATABASE_URL
export APP_MIGRATOR_PASSWORD="$(openssl rand -hex 24)"
export APP_RUNTIME_PASSWORD="$(openssl rand -hex 24)"
echo "migrator: $APP_MIGRATOR_PASSWORD"            # copy both into a password manager now; they go into Railway in section 4
echo "runtime:  $APP_RUNTIME_PASSWORD"
pnpm --filter @doc-chat/scripts bootstrap-roles
unset ADMIN_DATABASE_URL APP_MIGRATOR_PASSWORD APP_RUNTIME_PASSWORD
```

Expected: `ok  create role app_migrator`, `ok  create role app_runtime`, then six `ok` lines and
`done: database railway; ...`. Running it again prints `roles already present: app_migrator, app_runtime` and changes
nothing. 3. Postgres, Settings, Networking: **remove Public Access** again (egress is billed, and nothing else needs it).
Migrations run inside Railway (section 5), not from your laptop.

## 4. Variables

Set in each service's Variables tab. `${{Service.VAR}}` is Railway's reference syntax
([variables](https://docs.railway.com/variables/reference)); confirm each referenced name exists in the Variables tab of the
Postgres and Redis services (Railway's templates use `PGDATABASE`, `PGPORT`, `REDIS_URL`).

**web** (public)

| Variable             | Value                                           | Source                                                                                                       |
| -------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `DEPLOY_TARGET`      | `web`                                           | fixed                                                                                                        |
| `API_URL`            | `http://api.railway.internal:4000`              | fixed. Read at **build** time (Next bakes the `/api` rewrite), so changing it needs a rebuild, not a restart |
| `PORT`               | `3000`                                          | fixed; tells Railway's edge which port to route to                                                           |
| `S3_PUBLIC_ENDPOINT` | `https://<ACCOUNT_ID>.r2.cloudflarestorage.com` | same as the api's `S3_ENDPOINT`. Read at **build** time (Content-Security-Policy `connect-src`)              |

**api** (private)

| Variable                                                                            | Value                                                                                                                                | Source                                                                                                                                                 |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `DEPLOY_TARGET`                                                                     | `api`                                                                                                                                | fixed                                                                                                                                                  |
| `NODE_ENV`                                                                          | `production`                                                                                                                         | fixed. The image defaults to `production` (local compose overrides it with `development`); it makes the cookie `Secure` and refuses `AI_PROVIDER=fake` |
| `PORT`                                                                              | `4000`                                                                                                                               | fixed                                                                                                                                                  |
| `DATABASE_URL_RUNTIME`                                                              | `postgresql://app_runtime:<APP_RUNTIME_PASSWORD>@${{Postgres.RAILWAY_PRIVATE_DOMAIN}}:${{Postgres.PGPORT}}/${{Postgres.PGDATABASE}}` | password from section 3                                                                                                                                |
| `MIGRATOR_URL`                                                                      | same, with `app_migrator:<APP_MIGRATOR_PASSWORD>`                                                                                    | used only by the pre-deploy command. Do **not** set `DATABASE_URL_MIGRATOR` on the api: its presence makes the server migrate at boot                  |
| `REDIS_URL`                                                                         | `${{Redis.REDIS_URL}}`                                                                                                               | Railway Redis                                                                                                                                          |
| `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | from section 1.4                                                                                                                     | R2                                                                                                                                                     |
| `COOKIE_SECRET`                                                                     | 32+ random characters (`openssl rand -hex 32`); also keys the cache hashes                                                           | you generate it; changing it logs every visitor out                                                                                                    |
| `APP_ORIGIN`                                                                        | `https://<web-domain>`                                                                                                               | the web service's public address (step 5.4)                                                                                                            |
| `AI_PROVIDER`                                                                       | `gemini`                                                                                                                             | fixed                                                                                                                                                  |
| `GEMINI_API_KEY`                                                                    | `<gemini-key>`                                                                                                                       | Google AI Studio, **paid tier** key (a free-tier key only with `GEMINI_TIER=free`, below)                                                              |
| `GEMINI_TIER`                                                                       | `paid`                                                                                                                               | optional; `free` for a demo on Google's free tier (see "Running on the free Gemini tier" below)                                                        |
| `VOYAGE_API_KEY`                                                                    | `<voyage-key>`                                                                                                                       | Voyage dashboard                                                                                                                                       |
| `CLIENT_IP_HEADER`                                                                  | see section 7: leave unset until the probe passes, then `x-real-ip`                                                                  |                                                                                                                                                        |
| `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, `LANGFUSE_BASE_URL`                   | `<langfuse-...>`; optional                                                                                                           | tracing is off unless both keys are set; the worker takes the same three                                                                               |
| `LOG_LEVEL`                                                                         | `info`                                                                                                                               | optional                                                                                                                                               |

**worker** (private, no port)

| Variable                                                                                           | Value                   | Source                                        |
| -------------------------------------------------------------------------------------------------- | ----------------------- | --------------------------------------------- |
| `DEPLOY_TARGET`                                                                                    | `worker`                | fixed                                         |
| `NODE_ENV`                                                                                         | `production`            | fixed                                         |
| `DATABASE_URL_RUNTIME`                                                                             | as api                  |                                               |
| `DATABASE_URL_MIGRATOR`                                                                            | as api's `MIGRATOR_URL` | the worker's pg-boss connects as the migrator |
| `REDIS_URL`, `S3_*`, `AI_PROVIDER`, `GEMINI_API_KEY`, `VOYAGE_API_KEY`, `GEMINI_TIER`, `LOG_LEVEL` | as api                  |                                               |

Tip: Railway shared variables or "Raw Editor" avoid pasting the same values three times; the values still must never leave Railway.

### Running on the free Gemini tier (`GEMINI_TIER=free`)

Set `GEMINI_TIER=free` on **api** and **worker** (the same value on both) to run on Google's free Gemini tier and a Voyage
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

## 5. Deploy

Per-service settings that `railway/*.json` carry (enter by hand if a file is ignored; see
[config as code](https://docs.railway.com/config-as-code/reference)):

| Service  | Start command                                     | Health check        | Pre-deploy command                                                                                        | Restart                |
| -------- | ------------------------------------------------- | ------------------- | --------------------------------------------------------------------------------------------------------- | ---------------------- |
| `api`    | image default (`node --import tsx src/server.ts`) | `/api/health`, 60 s | `sh -c 'cd /repo/apps/api && DATABASE_URL_MIGRATOR="$MIGRATOR_URL" node --import tsx src/migrate-cli.ts'` | on failure, 5 retries  |
| `worker` | image default                                     | none (no port)      | none                                                                                                      | on failure, 10 retries |
| `web`    | `pnpm exec next start --port 3000 --hostname ::`  | `/`, 60 s           | none                                                                                                      | on failure, 5 retries  |

The pre-deploy command runs between build and deploy in a separate container with the service's variables and the private
network; if it fails, the deploy stops and is not retried
([pre-deploy command](https://docs.railway.com/deployments/pre-deploy-command)). It is the `migrate` Docker target's job
(`src/migrate-cli.ts`) run inside the api image, so migrations run once per deploy, as `app_migrator`, before the new api starts.

1. Deploy `api` first. Watch: build, pre-deploy prints `migrations applied`, health check passes.
2. Deploy `worker`. Log shows the pg-boss worker starting; no error about environment variables.
3. Deploy `web`.
4. `web`, Settings, Networking, **Generate Domain** (or add your custom domain). Put the result in `APP_ORIGIN` on the api
   and in the R2 CORS `AllowedOrigins`, then redeploy the api. (Writes from any other Origin get 403, by design.)
5. Confirm `api` and `worker` show **no** public domain.

## 6. Smoke test

From a checkout, once (`pnpm install`, then `pnpm --filter @doc-chat/e2e exec playwright install chromium`):

```sh
BASE_URL=https://<web-domain> pnpm e2e smoke
```

`BASE_URL` makes the run skip the local global setup (which clears a local Redis through docker compose) and target the
hosted site. The test loads `/`, uploads a one-page PDF (`e2e/fixtures/contract-1page.pdf`, one page read by Gemini, a few
cents), waits for Ready, asks "What is the notice period for termination?", expects the `[1]` citation, deletes the
document, and deletes anything it left behind even if a step fails. Expected: `1 passed`. Do not use `pnpm e2e -- smoke`
(the extra `--` makes Playwright run every spec). It creates one demo visitor, which counts toward the 20-new-visitors-per-hour
limit for your IP.

## 7. Post-deploy checks

1. **The api is not public.** In the Railway dashboard, `api` and `worker`, Settings, Networking show no public domain and no
   TCP proxy. From your laptop, `curl -sS -m 10 http://api.railway.internal:4000/api/health` must fail to resolve. The only way in
   is `curl -sS https://<web-domain>/api/health`, which returns `{"ok":true}` because web proxies `/api` to the private api.
2. **`AI_PROVIDER=gemini` in production, and `fake` refused.** In the api logs there are no "Invalid or missing environment
   variables" lines. To see the refusal without touching the live service, from your laptop in the checkout:
   `railway run --service api -- env AI_PROVIDER=fake node --import tsx apps/api/src/server.ts` should print
   `Invalid or missing environment variables: AI_PROVIDER` and exit 1 (it fails before connecting to anything; tested
   locally with `NODE_ENV=production`, same message).
3. **Client IP, and why `CLIENT_IP_HEADER` needs a probe.** The api never trusts `X-Forwarded-For`. With
   `CLIENT_IP_HEADER` unset it keys the per-IP limits by the socket address, which is the `web` service's private address for
   every visitor, so all visitors would share one 20-new-visitors-per-hour bucket. So set it to the header the edge writes.
   Railway documents `X-Real-IP` ("for identifying client's remote IP"), `X-Forwarded-Proto` and `X-Request-Start`
   ([specs and limits](https://docs.railway.com/networking/public-networking/specs-and-limits)). **The docs do not say
   whether the edge overwrites a client-sent `X-Real-IP`, and do not mention `X-Forwarded-For`.** Treat it as unverified
   and probe:
   1. Set `CLIENT_IP_HEADER=x-real-ip` on the api, redeploy.
   2. Open a Redis shell: Redis service, Data tab (or `railway connect Redis`). List keys: `SCAN 0 MATCH rl:* COUNT 1000`.
      After a normal first visit from your phone/laptop you should see `rl:newuser:<your public IP>` and `rl:ip:<your
public IP>` (an IPv6 address shows as its /64: `xxxx:xxxx:xxxx:xxxx::/64`). A `10.x`/`fd12:` private address means the header is not reaching the api.
   3. **Spoof probe.** From a fresh cookie jar send a forged header, then list the keys again:
      `curl -sS -o /dev/null -H 'X-Real-IP: 203.0.113.7' -H 'X-Forwarded-For: 203.0.113.8' https://<web-domain>/api/documents`
      Pass: no key contains `203.0.113.7` or `203.0.113.8` (the edge overwrote `X-Real-IP`, and `X-Forwarded-For` is
      ignored). Fail: `rl:newuser:203.0.113.7` exists, so a client can pick its IP: remove `CLIENT_IP_HEADER` and rely on the
      Cloudflare rule below, or ask Claude for another approach.
   4. Without Redis access, the same fact shows in behaviour: the 21st brand-new visitor from one real IP in an hour gets
      HTTP 429 "Too many new visitors from this network". Run `for i in $(seq 1 22); do curl -s -o /dev/null -w '%{http_code}\n'
-H "X-Real-IP: 203.0.113.$i" https://<web-domain>/api/documents; done` (no cookies kept, so each call is a new visitor).
      Pass: the 21st and 22nd print `429`. Fail: all `200` (forged IPs get their own buckets). This burns your own IP's
      quota for an hour and leaves 20 empty demo users; only do it if you cannot reach Redis.
   5. If the domain goes through the Cloudflare proxy (section 8), Railway sees Cloudflare's address in `X-Real-IP`.
      Use `CLIENT_IP_HEADER=cf-connecting-ip` instead, and remove the `*.up.railway.app` domain so nobody can reach the origin
      without Cloudflare (otherwise they can forge `CF-Connecting-IP`). This is my reasoning about how the two proxies
      chain, not something Railway's docs state: repeat the probe with `-H 'CF-Connecting-IP: 203.0.113.7'`.
4. **Budget.** Nothing to set (section 0; the pools reset at 00:00 UTC). After the smoke test, the Redis key
   `spend:reading:<YYYY-MM-DD>` holds today's reading spend in USD and is above 0.
5. **Private bucket.** Open `https://<ACCOUNT_ID>.r2.cloudflarestorage.com/<bucket>/<any key>` unsigned: expect 403. A source
   PDF opened in the UI loads (signed link, CORS ok; if the PDF stays blank, check the browser console for a CORS error and
   the `AllowedOrigins` value).
6. **Cookie.** In the browser, the `dc_uid` cookie is `Secure`, `HttpOnly`, `SameSite=Lax`.

## 8. Optional: Cloudflare rate-limit rule (edge, ~300 requests/min per IP)

Only if the custom domain's DNS is on Cloudflare and proxied (orange cloud). Dashboard, Security, Security rules, Create rule,
Rate limiting rules ([create a rule](https://developers.cloudflare.com/waf/rate-limiting-rules/create-zone-dashboard/)):

- Name `doc-chat per-IP`; match: Hostname equals `<web-domain>` (all paths).
- Counting characteristic: IP.
- Rate: **300 requests per 1 minute** on a paid plan. The Free plan allows one rule, counted over **10 seconds** only, with a
  10-second block ([rate limiting rules](https://developers.cloudflare.com/waf/rate-limiting-rules/)): use **50 requests per
  10 seconds**.
- Action: Block (default response; a custom response needs Pro).

The api's own limiter (300 requests/min per IP, 120/min per user) stays as the second layer.

## Sources

- Railway: [config as code reference](https://docs.railway.com/config-as-code/reference),
  [Dockerfiles](https://docs.railway.com/builds/dockerfiles), [monorepo](https://docs.railway.com/deployments/monorepo),
  [private networking](https://docs.railway.com/networking/private-networking/how-it-works),
  [specs and limits](https://docs.railway.com/networking/public-networking/specs-and-limits),
  [pre-deploy command](https://docs.railway.com/deployments/pre-deploy-command),
  [variables](https://docs.railway.com/variables/reference), [PostgreSQL](https://docs.railway.com/databases/postgresql),
  [target thread](https://station.railway.com/questions/how-can-i-specific-target-for-dockerfile-24307849).
- Cloudflare: [R2 CORS](https://developers.cloudflare.com/r2/buckets/cors/),
  [R2 presigned URLs](https://developers.cloudflare.com/r2/api/s3/presigned-urls/),
  [R2 API tokens](https://developers.cloudflare.com/r2/api/tokens/),
  [rate limiting rules](https://developers.cloudflare.com/waf/rate-limiting-rules/),
  [create a rate limiting rule](https://developers.cloudflare.com/waf/rate-limiting-rules/create-zone-dashboard/).
