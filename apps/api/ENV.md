# API environment variables

`.env.example` could not be read in the build environment, so every variable the API reads is listed here. Keep
`.env.example` in step with this list. Placeholder values are local-development dummies (see `docker-compose.yml`).

| Variable                | Required                     | Description                                                                                       | Placeholder                                                 |
| ----------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `NODE_ENV`              | no (default `development`)   | `production` makes the identity cookie `Secure`                                                   | `development`                                               |
| `PORT`                  | no (default `4000`)          | Port the API listens on                                                                           | `4000`                                                      |
| `DATABASE_URL_RUNTIME`  | yes                          | Postgres URL for the `app_runtime` role (RLS-bound, no DDL)                                       | `postgres://app_runtime:runtime@127.0.0.1:55442/doc_chat`   |
| `DATABASE_URL_MIGRATOR` | no                           | `app_migrator` URL; when set, the server runs migrations at boot                                  | `postgres://app_migrator:migrator@127.0.0.1:55442/doc_chat` |
| `REDIS_URL`             | yes                          | Redis for the spend guard and rate limits                                                         | `redis://127.0.0.1:56379`                                   |
| `S3_ENDPOINT`           | yes                          | S3-compatible endpoint (MinIO locally, R2 in production)                                          | `http://127.0.0.1:59100`                                    |
| `S3_REGION`             | yes                          | Bucket region (`auto` for R2)                                                                     | `us-east-1`                                                 |
| `S3_BUCKET`             | yes                          | Bucket name                                                                                       | `doc-chat`                                                  |
| `S3_ACCESS_KEY_ID`      | yes                          | Object store access key                                                                           | `minio-dev`                                                 |
| `S3_SECRET_ACCESS_KEY`  | yes                          | Object store secret key                                                                           | `minio-dev-secret`                                          |
| `COOKIE_SECRET`         | yes                          | Signs the `dc_uid` cookie; at least 32 characters                                                 | `change-me-to-a-random-string-of-32+chars`                  |
| `APP_ORIGIN`            | yes                          | The web app's origin; cross-origin writes from any other Origin get 403                           | `http://localhost:3000`                                     |
| `AI_PROVIDER`           | yes                          | `gemini` (real) or `fake` (deterministic, no keys); `fake` is refused when `NODE_ENV=production`  | `fake`                                                      |
| `S3_PUBLIC_ENDPOINT`    | no                           | Endpoint in signed file links, when the browser reaches the store at another address than the API | `http://localhost:59100`                                    |
| `GEMINI_API_KEY`        | only if `AI_PROVIDER=gemini` | Gemini API key (paid tier)                                                                        | `your-gemini-key`                                           |
| `VOYAGE_API_KEY`        | only if `AI_PROVIDER=gemini` | Voyage reranker key                                                                               | `your-voyage-key`                                           |
| `LOG_LEVEL`             | no (default `info`)          | pino log level                                                                                    | `info`                                                      |
