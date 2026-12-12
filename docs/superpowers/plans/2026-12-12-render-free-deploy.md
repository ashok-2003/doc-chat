# Render free deploy: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Doc Chat runs on Render's free plan at $0 a month:
- one web service (website, API and worker in one Node process);
- free Postgres 18;
- free Key Value;
- the R2 bucket `doc-chat-files`.

**Architecture:**
- **One process:** a new entry `apps/worker/src/render.ts` boots the database roles, migrates, then starts the worker
  and the Express API in one process. The API also serves the Next.js static export with the same security headers
  Next sets today.
- **Packaging:** a Dockerfile stage `render` builds that image, and `render.yaml` describes the three Render resources.

**Tech Stack:** Node 24, TypeScript ESM under tsx, Express 5, pg-boss 12, Next.js static export, Docker,
Render Blueprint.

**Spec:** `docs/superpowers/specs/2026-12-12-render-free-deploy-design.md` (read it first; it is the authority).

## Global Constraints

**Local dev**
- Compose, `apps/api/src/server.ts`, `apps/worker/src/main.ts` and the e2e suite keep working unchanged.
- Every new environment knob defaults to today's value.

**Runtime limits (Render free)**
- The free web service has 512 MB RAM and 0.1 CPU and listens on Render's `PORT`.
- Pick values that fit; measure them, don't guess.

**Database roles**
- The runtime role must not be a superuser, have BYPASSRLS, or own any table in the `public` schema. The process exits
  before serving if it does.
- `CREATE ROLE` being refused is a hard boot failure, with a message naming the cause. There is no silent single-role
  fallback.
- Role passwords are `HMAC-SHA256(ROLE_PASSWORD_SEED, roleName)`, hex.

**Secrets**
- No secret in git, logs or URLs.
- Error messages name variables, never values.
- Ashok types `GEMINI_API_KEY`, `VOYAGE_API_KEY`, `S3_ENDPOINT`, `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` himself
  (`sync: false`).
- `COOKIE_SECRET` and `ROLE_PASSWORD_SEED` use `generateValue: true`.

**Render settings**
- Region `singapore` for all three resources.
- Postgres major version 18.
- `S3_BUCKET=doc-chat-files`, `S3_REGION=auto`.
- `NODE_ENV=production`, `AI_PROVIDER=gemini`, `GEMINI_TIER=free`.
- `CLIENT_IP_HEADER` stays unset.

**Repo rules**
- Commits use Ashok Kumar <ashokgupta2678@gmail.com>.
- Never touch `.env` and never read it.
- CI stays off.
- Commit trailer:

  ```
  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
  Claude-Session: https://claude.ai/code/session_017dmXBSfRaeXhW8KPXa8xfv
  ```

## Review Focus

1. **Static serving:** `/api/*` routes always win over static files. An unknown `/api/x` still gets the API's JSON 404,
   never `index.html`. A deep link like `/anything` gets `index.html` only if the export has no such file.
2. **Headers:**
   - The CSP and security headers apply to the HTML and static assets.
   - The SSE answer stream keeps `Cache-Control: no-cache, no-transform` and is not compressed or buffered.
3. **Restarts:** a restart with the roles already present changes only the passwords, and migrations are a no-op. Two
   boots racing must not fail: Render can overlap old and new instances during a deploy.
4. **A slow boot:** on 0.1 CPU, the health check answers 200 within Render's timeout once the server listens. Role
   bootstrap and migration happen before listen.
5. **Memory:** ingesting the largest eval PDF under `--memory=512m` does not kill the process. If it does, the deploy's
   file limits come down and the numbers are recorded.

---

### Task 1: One-process runtime with boot-time role bootstrap and static website

**Files:**
- Create: `packages/db/src/bootstrap-roles.ts`: move the role planner here from `scripts/bootstrap-hosted-roles.ts`,
  which then imports it, keeping its CLI.
- Create: `apps/worker/src/render.ts`: the one-process entry.
- Create: `apps/api/src/static-site.ts`: serves the export with the security headers.
- Move: `apps/web/lib/security-headers.ts` → `packages/shared/src/security-headers.ts`. The web app re-exports it or
  imports it from there.
- Modify:
  - `apps/web/next.config.ts`: static export when `NEXT_OUTPUT=export`;
  - `apps/worker/src/pdf-isolate.ts`, `apps/worker/src/boss.ts`: env knobs;
  - `apps/api/src/app.ts`: optional static mount.
- Test: `packages/db/test/bootstrap-roles.test.ts`, `apps/api/test/static-site.test.ts`,
  `apps/worker/test/render-boot.test.ts`, plus the existing tests of the moved code.

**Interfaces:**
- Produces:

```ts
// packages/db/src/bootstrap-roles.ts
export function rolePassword(seed: string, role: "app_migrator" | "app_runtime"): string; // hex HMAC-SHA256
export async function ensureRoles(adminUrl: string, seed: string): Promise<{ migratorUrl: string; runtimeUrl: string }>;
//   idempotent; sets both passwords every call; CREATE EXTENSION IF NOT EXISTS vector; grants = docker/postgres-init/10-roles.sql
//   throws RoleBootstrapError("CREATE ROLE was refused for the database's admin user: ...") on insufficient_privilege
export async function assertRuntimeRoleIsolated(runtimeUrl: string): Promise<void>;
//   throws if rolsuper, rolbypassrls, or the role owns any table in schema public

// apps/api/src/static-site.ts
export function staticSite(dir: string, opts: { objectStore: string | undefined }): express.Router;

// apps/api/src/app.ts: createApp(deps, log, opts?: { staticDir?: string }). When set, mounts staticSite after every /api route.
```

- Env knobs:

  | Variable | Default | Used by |
  |---|---|---|
  | `PDF_HEAP_MB` | 512 | `DEFAULT_PDF_LIMITS.heapMb` |
  | `INGEST_CONCURRENCY` | 2 | ingest `localConcurrency` |
  | `DB_POOL_MAX` | the pool's current max | `createPool` |

- `render.ts` reads:
  - `DATABASE_URL` (admin; Render `fromDatabase.connectionString`);
  - `ROLE_PASSWORD_SEED`;
  - `STATIC_DIR` (default `/app/apps/web/out`);
  - everything `apps/api` config reads, except `DATABASE_URL_RUNTIME` and `DATABASE_URL_MIGRATOR`, which it builds.
- In one process the API's enqueue uses the worker's pg-boss (`startWorker(...).enqueue`), not a second instance.
- `APP_ORIGIN` comes from Render's `RENDER_EXTERNAL_URL` when `APP_ORIGIN` is unset.

- [ ] **Step 1:** Write failing tests in `packages/db/test/bootstrap-roles.test.ts` against the testcontainers Postgres,
  using a superuser admin URL:
  - "creates both roles and returns working URLs": both URLs connect, and `select current_user` matches.
  - "is idempotent and rotates passwords from the seed": a second call with seed B makes the seed-A URL fail auth and
    the seed-B URL work.
  - "two concurrent calls both succeed".
  - "grants match 10-roles.sql": as runtime, the app tables can be selected; `create table` in public is refused.
  - "assertRuntimeRoleIsolated rejects a BYPASSRLS role": `alter role app_runtime bypassrls`, then expect a throw;
    restore afterwards.
  - "assertRuntimeRoleIsolated rejects a role that owns a public table".
  - "a CREATE ROLE refusal names the cause": the admin is a role without CREATEROLE; expect `RoleBootstrapError`
    whose message contains `CREATE ROLE was refused`.
- [ ] **Step 2:** Run `pnpm --filter @doc-chat/db test bootstrap-roles` with `DOCKER_HOST` and
  `TESTCONTAINERS_DOCKER_SOCKET_OVERRIDE` set. Expect FAIL (module not found).
- [ ] **Step 3:** Implement `bootstrap-roles.ts`.
  - Reuse `planBootstrap` / `quoteLiteral` / `quoteIdent` from the moved planner. Don't duplicate the grant list.
  - Serialize concurrent boots with `pg_advisory_lock` on a fixed key.
  - Update `scripts/bootstrap-hosted-roles.ts` to import from `@doc-chat/db`. Its own tests stay green.
- [ ] **Step 4:** Run the db and scripts tests. Expect PASS.
- [ ] **Step 5:** Write failing tests in `apps/api/test/static-site.test.ts`. They use supertest on
  `createApp(fakeDeps, log, { staticDir: tmp })`, with a temp dir holding `index.html` and `_next/static/a.js`.
  - `GET /` serves `index.html` with the same CSP string `cspFor({ objectStore, dev: false })` returns, plus the other
    `securityHeaders` entries.
  - `GET /_next/static/a.js` is served with an immutable cache header.
  - `GET /api/does-not-exist` returns the API's JSON 404, not HTML.
  - `GET /api/health` returns 200 JSON.
  - The SSE route's headers are unchanged when the static mount is on. Reuse the existing ask-stream test's setup.
- [ ] **Step 6:** Implement `staticSite` with `express.static` (no compression) and the `createApp` option. Move the
  security headers module into `@doc-chat/shared` and keep the web tests green. In `next.config.ts`:
  - `output: "export"` when `process.env.NEXT_OUTPUT === "export"`;
  - in that mode, omit `rewrites`/`headers` (export does not support them) and set `images.unoptimized` if needed.
  `pnpm --filter @doc-chat/web build` without the flag must behave as today.
- [ ] **Step 7:** Run the api and web tests. Expect PASS. Run `NEXT_OUTPUT=export pnpm --filter @doc-chat/web build`.
  Expect `apps/web/out/index.html`.
- [ ] **Step 8:** Write failing tests in `apps/worker/test/render-boot.test.ts` for a pure helper
  `renderConfig(env): { adminUrl; seed; staticDir; appOrigin; ... }`:
  - it names missing variables without printing values;
  - `APP_ORIGIN` falls back to `RENDER_EXTERNAL_URL`;
  - `PORT` is honoured.
  Then implement `render.ts`:
  1. `ensureRoles`;
  2. `migrate(migratorUrl)`;
  3. `assertRuntimeRoleIsolated(runtimeUrl)`;
  4. `startWorker`;
  5. `createApp` with `enqueue` from the worker and `staticDir`;
  6. `listen(PORT)`;
  7. on SIGTERM, close the server, then the worker, tracer, pools and Redis.
  Add the env knobs `PDF_HEAP_MB`, `INGEST_CONCURRENCY` and `DB_POOL_MAX` with unit tests that their defaults are
  unchanged.
- [ ] **Step 9:** Run `pnpm typecheck && pnpm test && pnpm lint && pnpm format:check` with the Docker env set. Expect all
  green. Report the test counts.
- [ ] **Step 10:** Commit `feat(deploy): one-process runtime for Render (roles bootstrapped at boot, website served by
  the API)`.

### Task 2: Render image, Blueprint, memory measurement, docs

**Files:**
- Modify: `Dockerfile`: stage `render`.
- Create: `render.yaml`.
- Modify: `packages/shared/test/deploy-files.test.ts`.
- Delete: `railway/api.json`, `railway/worker.json`, `railway/web.json`.
- Modify: `docs/deploy.md` (rewrite), `docs/limits.md`, `docs/build-log.md`.

**Interfaces:**
- Consumes from Task 1:
  - the entry `apps/worker/src/render.ts`;
  - static export via `NEXT_OUTPUT=export`, output in `apps/web/out`;
  - env knobs `PDF_HEAP_MB`, `INGEST_CONCURRENCY`, `DB_POOL_MAX`;
  - `DATABASE_URL` / `ROLE_PASSWORD_SEED` / `STATIC_DIR`.

- [ ] **Step 1:** Check against Render's docs (render.com/docs/docker, /blueprint-spec, /environment-variables):
  - whether Render passes env vars to `docker build` as build args, and whether a Blueprint can pick a Dockerfile target;
  - which client-IP header Render's edge sets and overwrites.
  Write each answer with its URL into `docs/deploy.md`. If neither a build arg nor a target works, make `render` the
  default of the final `deploy` alias (`ARG DEPLOY_TARGET=render`). Compose names explicit targets, so it is unaffected.
- [ ] **Step 2:** Write the failing checks in `deploy-files.test.ts`, replacing the Railway ones:
  - `render.yaml` parses (use the `yaml` package if it is already a dependency, else a minimal check);
  - every resource is `plan: free`, `region: singapore`, Postgres `postgresMajorVersion: "18"`, Key Value
    `ipAllowList: []`;
  - the web `healthCheckPath` is `/api/health`;
  - the five Ashok-entered keys are `sync: false` with no value;
  - `COOKIE_SECRET` and `ROLE_PASSWORD_SEED` use `generateValue: true`;
  - `DATABASE_URL` is `fromDatabase` with `property: connectionString`;
  - `REDIS_URL` is `fromService` `type: keyvalue`;
  - no key or password-looking value appears anywhere in the file;
  - the Dockerfile has a `render` stage whose CMD runs `src/render.ts`.
- [ ] **Step 3:** Add the Dockerfile stage `render`. It builds the web export with `NEXT_OUTPUT=export`, then copies
  `apps/web/out` into a worker-deps-based image. CMD:
  `node --max-old-space-size=${NODE_HEAP_MB:-256} --import tsx src/render.ts`, via `sh -c` or an entry script.
  Write `render.yaml` per the spec §5 and the constraints above. Run the deploy-files test. Expect PASS.
- [ ] **Step 4: Measure.**
  1. Build: `docker build --target render -t doc-chat-render .`.
  2. Run it with `--memory=512m --cpus=0.1` on compose's network:
     - `DATABASE_URL` = the compose superuser URL;
     - fake AI provider with `NODE_ENV=development`;
     - MinIO as S3;
     - `APP_ORIGIN=http://localhost:<port>`.
  3. Upload and ingest the 20-page lease fixture and the largest PDF under `evals/`. Ask one question each.
  4. Record from `docker stats`: peak memory, ingest time, first-token time.
  5. Pick the Render values for `NODE_HEAP_MB`, `PDF_HEAP_MB`, `INGEST_CONCURRENCY` and `DB_POOL_MAX` from the
     measurement, with headroom. If the largest PDF cannot fit, set lower file limits by env for Render and record why.
  6. Restart the container once and confirm a clean second boot (Review Focus 3).
  7. Put the numbers in `docs/limits.md` and `docs/build-log.md`.
- [ ] **Step 5:** Rewrite `docs/deploy.md` for Render + R2 (spec §6). Keep sections 1b (Voyage opt-out) and the Langfuse
  note. Delete `railway/`. Run `pnpm typecheck && pnpm test && pnpm lint && pnpm format:check`. Then run the compose
  e2e suite (`docker compose up -d --build --wait` with the Docker env, then `pnpm e2e`). Expect all green.
- [ ] **Step 6:** Commit `feat(deploy): Render Blueprint and one-process image; Railway files removed; measured limits`.
