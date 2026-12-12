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

Smoke check without keys: `AI_PROVIDER=fake pnpm eval --config rerank --limit 5` (the scanned PDF cannot be read by the
fake reader, so it is skipped there).
