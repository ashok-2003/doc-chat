# Eval results

Committed here: one `{config}-{date}.json` per ablation config (`vector`, `hybrid`, `rerank`, `full`) from a run with
real providers, and the `ablation.md` table built from them. Runs with fake providers write to `smoke/`, which is
gitignored and never committed.

## How results are produced

Needs the local stack (`pnpm services:up`) with migrations applied, and in the environment (or the repo-root `.env`)
`DATABASE_URL_RUNTIME`, `AI_PROVIDER=gemini`, `GEMINI_API_KEY`, `VOYAGE_API_KEY`.

1. `pnpm eval --config vector`, then `hybrid`, then `rerank`. A real run prints an estimated cost and needs `--yes`
   to start. The first run ingests the corpus into the eval user (page reading of the scanned PDFs costs money);
   later runs reuse it. `--limit n` runs the first n items.
2. `pnpm eval:calibrate` reads the newest `rerank-*.json` (gates off, rerank scores and sufficiency verdicts recorded),
   searches `abstainBelow` and `answerAbove` for the highest coverage at >= 95% selective accuracy, and prints the pair
   and a table of candidates. It makes no AI calls and does not edit anything: write the pair into `RAG.gate` in
   `packages/shared/src/rag-config.ts`.
3. `pnpm eval --config full` runs again with the calibrated gates.
4. `pnpm eval:report` writes `ablation.md` from the newest result of each config.

Every run bypasses all caches and the demo spend pools. Its AI calls are recorded in `ai_usage` under the fixed eval user
(`00000000-0000-4000-8000-0000e7a10001`; fake-provider smoke runs use a separate user, `...0000e7a1e7a1`, so fake embeddings never mix with the real corpus), and the run's cost is printed at the end.

### Running on the free Gemini tier

With `GEMINI_TIER=free` (Flash-Lite does the answers; about 3 Flash-Lite calls per item, against 500 a day and 15 a minute)
items run one at a time and a transient 429 is waited out (the provider's `retryDelay`, up to 90 s a wait, about 6 tries).
Every item's result is appended to `evals/results/partial/{config}-{date}.jsonl` as soon as it is done (git-ignored). When
the daily quota runs out the run stops and prints

    Daily free quota used after N of M items. Run again after <time> with --resume.

and **exits with code 3**, which means "unfinished, not failed" (0 is a complete run, 1 an error). Run again after the quota
resets (midnight Pacific time, 08:00 UTC in winter; the message gives your local time) with `pnpm eval --config full
--resume` (the newest partial of that config) or `--resume <file>`: finished items are skipped, an item that ended in an
error is tried again, and once every item has a result the final `{config}-{date}.json` is written exactly as before. A run
without `--resume` starts fresh and discards today's partial file of that config. The cost printed at the end covers the last
session only. The first run also ingests the corpus; a daily quota during that ingest leaves the document paused, and the
run stops with "Ingest did not finish": start it again after the reset.

Smoke check without keys: `AI_PROVIDER=fake pnpm eval --config rerank --limit 5` (the scanned PDF cannot be read by the
fake reader, so it is skipped there).
