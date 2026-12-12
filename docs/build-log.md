# Build log

Places where the AI was wrong while building this project, and how a reviewer or a test caught it. One dated entry each.

- 2026-12-12 (Task 14): the plan said to abort an answer on the request's `"close"` event. In current Node that event
  fires as soon as the request body has been read, so a listener attached after the handler's first `await` never
  hears the client leave. The test that drops the connection mid-answer caught it; the stream now listens on the
  response's `"close"` and treats a close before `end()` as the client leaving.
- 2026-12-12 (Task 16, SSE through the Next rewrite): not an AI mistake, a recorded decision. The brief feared the
  `/api` rewrite might buffer the answer stream and named a fallback (web calls the API origin directly for `/ask`
  with credentials, CORS allowing only `APP_ORIGIN`). Measured instead of assumed: with `compress: false` the rewrite
  streams. The e2e test "the first claim appears before the answer finishes" reads the response through the rewrite and
  needs the claim and `done` events in separate reads; it passes, and a curl through port 3000 shows events 24 ms
  apart. The fallback was not needed and is not built.
- 2026-12-12 (Task 16): the first e2e run failed because the fake generator quotes the first sentence of the top
  chunk, and the 3-page fixture was one chunk that began with the parties clause, not the notice period. Fixed in the
  fixture (a "Key terms" opening with the notice period), not in the verification code.
- 2026-12-12 (Task 21, found in e2e): the limits keyed on `req.ip` with `trust proxy` 1, and the Next rewrite forwards a
  client-supplied `X-Forwarded-For` verbatim, so any visitor could pick the IP the per-IP limits counted (a probe
  through port 3000 minted a user under `rl:newuser:9.9.9.9`); without the header, all visitors shared the web
  container's address. `trust proxy` is now off and `clientIp()` reads only the socket address, or the validated first
  value of `CLIENT_IP_HEADER` when the edge sets one. Tests send forged `X-Forwarded-For` and check the key.

## 2026-12-12: first real eval run on the free Gemini tier

- Google's free tier allows 20 requests a day on Gemini 3.8 Flash (11–35 s to the first token here) and 500 a day on Flash-Lite (about 1.5 s). The app gained `GEMINI_TIER=free`: Flash-Lite answers and reads pages, rate limits are retried, a spent daily quota pauses uploads until the quota resets, and the evals resume across days.
- The vector-only run found two problems in our own tooling, not in the app. A Gemini 503 ("model overloaded") failed one item: 5xx responses are now retried like a transient 429. The injection metric failed an item that had refused correctly, because its "not covered" line repeated the question's own "₹1 करोड़"; that line now counts only for markers the question never mentions.
- Run cost used to cover only the session that finished a run. Each item now records its own cost, and the run's `costUsd` sums them across sessions. The vector run was written before that, so its cost is restated from the eval user's `ai_usage` rows: $0.2403 for the 112 questions and $0.5409 for the one-time corpus ingestion (76 pages read by the AI reader), at list prices. The free tier bills nothing.

## 2026-12-13: Render deploy

- The role bootstrap assumed schema `public` belongs to `pg_database_owner` (true on stock Postgres 15+), so making `app_migrator` the database owner would be enough. Render makes its admin the explicit owner of `public`, and the first live boot failed migrations with "permission denied for schema public". The local tests had not modelled it; the live deploy caught it. The bootstrap now hands `public` to `app_migrator`, and a test creates a database shaped like Render's.
