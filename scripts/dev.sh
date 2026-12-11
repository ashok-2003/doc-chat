#!/usr/bin/env bash
# Local development without app containers: starts Postgres, Redis and MinIO in Docker, applies migrations, then runs
# the api, worker and web with file watching on the host. Ctrl-C stops the three apps (the services keep running;
# stop them with `pnpm services:down`). Needs a .env (copy .env.example). Uses the fake AI provider unless .env says otherwise.
set -euo pipefail
cd "$(dirname "$0")/.."

if [ ! -f .env ]; then
  echo "No .env found. Run: cp .env.example .env" >&2
  exit 1
fi
set -a
# shellcheck disable=SC1091
. ./.env
set +a
export AI_PROVIDER="${AI_PROVIDER:-fake}"

pnpm services:up
(cd apps/api && pnpm exec tsx src/migrate-cli.ts)

pids=()
cleanup() { kill "${pids[@]}" 2>/dev/null || true; }
trap cleanup EXIT INT TERM

(cd apps/api && pnpm dev) & pids+=($!)
(cd apps/worker && pnpm exec tsx watch src/main.ts) & pids+=($!)
(cd apps/web && API_URL="${API_URL:-http://localhost:4000}" pnpm dev) & pids+=($!)
echo "Web on http://localhost:3000, api on http://localhost:4000. Ctrl-C to stop."
wait
