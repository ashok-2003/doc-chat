# One recipe for the four runnable pieces: api, worker, web and migrate. Workspace packages ship TypeScript source,
# so the api and worker run under tsx exactly as in development; only the web app has a build step.
# Build one with: docker build --target api|worker|web|migrate|render .
# Render builds without a target, so the last stage, "deploy", is an alias for the one named by DEPLOY_TARGET (default
# render; Render also passes service variables as build arguments). Compose names its targets and never builds it.
ARG DEPLOY_TARGET=render

FROM node:24-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS base
ENV PNPM_HOME=/pnpm CI=true
ENV PATH=$PNPM_HOME:$PATH
# The pnpm version comes from "packageManager" in package.json.
RUN corepack enable
WORKDIR /repo

# turbo prune cuts the monorepo down to one app and the packages it needs: manifests and a pruned lockfile in out/json,
# sources in out/full. Installing from out/json first means the dependency layer is rebuilt only when dependencies change.
FROM base AS pruner
RUN npm install --global turbo@2.11.14
COPY . .
FROM pruner AS prune-api
RUN turbo prune @doc-chat/api --docker
FROM pruner AS prune-worker
RUN turbo prune @doc-chat/worker --docker
FROM pruner AS prune-web
RUN turbo prune @doc-chat/web --docker

# ---- api ----
FROM base AS api-deps
COPY --from=prune-api /repo/out/json/ .
RUN pnpm install --frozen-lockfile --prod
FROM base AS api
ENV NODE_ENV=production
COPY --from=api-deps --chown=node:node /repo/ .
COPY --from=prune-api --chown=node:node /repo/out/full/ .
USER node
WORKDIR /repo/apps/api
EXPOSE 4000
CMD ["node", "--import", "tsx", "src/server.ts"]

# ---- migrate: the api image, run once to bring the database up to date as app_migrator ----
FROM api AS migrate
CMD ["node", "--import", "tsx", "src/migrate-cli.ts"]

# ---- worker ----
FROM base AS worker-deps
COPY --from=prune-worker /repo/out/json/ .
RUN pnpm install --frozen-lockfile --prod
FROM base AS worker
ENV NODE_ENV=production
COPY --from=worker-deps --chown=node:node /repo/ .
COPY --from=prune-worker --chown=node:node /repo/out/full/ .
USER node
WORKDIR /repo/apps/worker
CMD ["node", "--max-old-space-size=1024", "--import", "tsx", "src/main.ts"]

# ---- web: Next builds at image build time; the API address for the /api rewrite is fixed then ----
FROM base AS web-src
COPY --from=prune-web /repo/out/json/ .
RUN pnpm install --frozen-lockfile
COPY --from=prune-web /repo/out/full/ .
# The web tsconfig extends the root one, which turbo prune leaves out.
COPY tsconfig.base.json .
FROM web-src AS web-build
ARG API_URL=http://api:4000
# The object store origin the signed PDF links point at, for the Content-Security-Policy (baked in at build).
ARG S3_PUBLIC_ENDPOINT=
ENV API_URL=$API_URL S3_PUBLIC_ENDPOINT=$S3_PUBLIC_ENDPOINT NEXT_TELEMETRY_DISABLED=1
RUN pnpm --filter @doc-chat/web build
FROM base AS web
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1
COPY --from=web-build --chown=node:node /repo/ .
USER node
WORKDIR /repo/apps/web
EXPOSE 3000
CMD ["pnpm", "exec", "next", "start", "--port", "3000", "--hostname", "0.0.0.0"]

# ---- render: website, API and ingest worker in one process, for Render's free plan (512 MB, 0.1 CPU) ----
# The website is a static export the API serves (with the security headers next.config.ts sets in the web image).
FROM web-src AS web-export
ENV NEXT_OUTPUT=export NEXT_TELEMETRY_DISABLED=1
RUN pnpm --filter @doc-chat/web build
FROM worker AS render
COPY --from=web-export --chown=node:node /repo/apps/web/out /repo/apps/web/out
ENV STATIC_DIR=/repo/apps/web/out NODE_HEAP_MB=192
EXPOSE 10000
# sh -c so NODE_HEAP_MB (a service variable) sets the heap cap; exec so node receives SIGTERM directly.
CMD ["sh", "-c", "exec node --max-old-space-size=${NODE_HEAP_MB} --import tsx src/render.ts"]

# ---- deploy: whichever stage DEPLOY_TARGET names (the default build, as Render runs it) ----
FROM ${DEPLOY_TARGET} AS deploy
