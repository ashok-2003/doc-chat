import type { OnUsage, Providers, SpendGuard } from "@doc-chat/ai";
import type { Enqueue } from "@doc-chat/db";
import type { Redis } from "ioredis";
import type { Pool } from "pg";
import type { ApiConfig } from "./config.js";
import type { ObjectStore } from "./object-store.js";

/** ai_usage rows are per user, so routes build their providers with a recorder bound to the caller. */
export type AiFactory = (onUsage: OnUsage) => Providers;

export type AppDeps = {
  pool: Pool;
  redis: Redis;
  enqueue: Enqueue;
  store: ObjectStore;
  ai: AiFactory;
  spend: SpendGuard;
  config: ApiConfig;
};
