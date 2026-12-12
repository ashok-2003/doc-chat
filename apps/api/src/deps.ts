import type { OnUsage, Providers, SpendGuard, Tracer } from "@doc-chat/ai";
import type { Enqueue } from "@doc-chat/db";
import type { Redis } from "ioredis";
import type { Pool } from "pg";
import type { ApiConfig } from "./config.js";
import type { ObjectStore } from "./object-store.js";
import type { Limiter } from "./upload/limiter.js";

/** ai_usage rows are per user, so routes build their providers with a recorder bound to the caller. */
export type AiFactory = (onUsage: OnUsage) => Providers;

/** Upload tuning; production uses the defaults, tests inject small values. */
export type UploadOptions = { limiter?: Limiter; receiveTimeoutMs?: number; tmpRoot?: string };

export type AppDeps = {
  upload?: UploadOptions;
  pool: Pool;
  redis: Redis;
  enqueue: Enqueue;
  store: ObjectStore;
  ai: AiFactory;
  spend: SpendGuard;
  config: ApiConfig;
  /** Langfuse tracing; without it a no-op tracer is used. */
  tracer?: Tracer;
};
