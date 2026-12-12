// Configuration of the one-process entry (render.ts): what the platform gives (an admin database URL, a seed, a port)
// plus everything apps/api reads, validated once, up front. A failure names the variables and never prints a value.
import { ApiConfigSchema, type ApiConfig } from "@doc-chat/api/config";
import { withoutEmpty } from "@doc-chat/api/env";
import { z } from "zod";

export class RenderConfigError extends Error {
  constructor(names: string[]) {
    super(`Invalid or missing environment variables: ${names.join(", ")}`);
    this.name = "RenderConfigError";
  }
}

const Own = z.object({
  /** The database's admin connection string (Render: fromDatabase.connectionString). */
  DATABASE_URL: z.string().min(1),
  /** Seeds the two roles' passwords (see ensureRoles). */
  ROLE_PASSWORD_SEED: z.string().min(16),
  STATIC_DIR: z.string().min(1).default("/app/apps/web/out"),
});

export type RenderConfig = {
  adminUrl: string;
  seed: string;
  staticDir: string;
  port: number;
  appOrigin: string;
  logLevel: string;
  /** The API's configuration with the two role URLs that ensureRoles produced. */
  apiConfig(urls: { migratorUrl: string; runtimeUrl: string }): ApiConfig;
};

export function renderConfig(rawEnv: NodeJS.ProcessEnv): RenderConfig {
  const env = withoutEmpty(rawEnv);
  // Render's own URL when APP_ORIGIN is not set by hand.
  const appOrigin = env.APP_ORIGIN ?? env.RENDER_EXTERNAL_URL;
  const own = Own.safeParse(env);
  // The role URLs do not exist yet: the admin URL stands in so the rest of the API's configuration can be checked now.
  const api = ApiConfigSchema.safeParse({
    ...env,
    ...(appOrigin !== undefined && { APP_ORIGIN: appOrigin }),
    DATABASE_URL_RUNTIME: env.DATABASE_URL ?? "unset",
    DATABASE_URL_MIGRATOR: undefined,
  });
  const names = new Set<string>();
  if (!own.success) for (const issue of own.error.issues) names.add(issue.path.join("."));
  if (!api.success)
    for (const issue of api.error.issues) {
      const name = issue.path.join(".");
      if (name !== "DATABASE_URL_RUNTIME") names.add(name);
    }
  if (!own.success || !api.success) throw new RenderConfigError([...names]);
  const base = api.data;
  return {
    adminUrl: own.data.DATABASE_URL,
    seed: own.data.ROLE_PASSWORD_SEED,
    staticDir: own.data.STATIC_DIR,
    port: base.PORT,
    appOrigin: base.APP_ORIGIN,
    logLevel: env.LOG_LEVEL ?? "info",
    apiConfig: (urls) => ({ ...base, DATABASE_URL_RUNTIME: urls.runtimeUrl, DATABASE_URL_MIGRATOR: urls.migratorUrl }),
  };
}
