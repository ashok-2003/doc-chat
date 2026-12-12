import { z } from "zod";
import { withoutEmpty } from "./env.js";

const Base = z.object({
  NODE_ENV: z.string().default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  DATABASE_URL_RUNTIME: z.string().min(1),
  /** When set, the server applies migrations at boot (local development). Production runs them as a separate step. */
  DATABASE_URL_MIGRATOR: z.string().min(1).optional(),
  REDIS_URL: z.string().min(1),
  S3_ENDPOINT: z.string().min(1),
  S3_REGION: z.string().min(1),
  S3_BUCKET: z.string().min(1),
  S3_ACCESS_KEY_ID: z.string().min(1),
  S3_SECRET_ACCESS_KEY: z.string().min(1),
  COOKIE_SECRET: z.string().min(32),
  /** Normalised to a bare origin ("https://x.example/" becomes "https://x.example"), as browsers send in Origin. */
  APP_ORIGIN: z.string().transform((value, ctx) => {
    try {
      return new URL(value).origin;
    } catch {
      ctx.addIssue({ code: "custom", message: "must be a URL" });
      return z.NEVER;
    }
  }),
  AI_PROVIDER: z.enum(["gemini", "fake"]),
  GEMINI_API_KEY: z.string().min(1).optional(),
  VOYAGE_API_KEY: z.string().min(1).optional(),
  /** "free": Google's free Gemini tier. Flash-Lite answers and reads pages, rate limits end a question with "AI busy". */
  GEMINI_TIER: z.enum(["free", "paid"]).default("paid"),
  /** Endpoint put in signed file links, when the browser reaches the object store at another address than the API. */
  S3_PUBLIC_ENDPOINT: z.string().min(1).optional(),
  /**
   * Header carrying the real client IP (e.g. "x-real-ip"), set and overwritten by the platform edge. Unset: the socket
   * address is used. Only set it when the API is reachable through that edge alone, or a client can send any IP.
   */
  CLIENT_IP_HEADER: z
    .string()
    .regex(/^[A-Za-z0-9-]+$/, "must be a header name")
    .transform((v) => v.toLowerCase())
    .optional(),
});

export const ApiConfigSchema = Base.superRefine((env, ctx) => {
  if (env.AI_PROVIDER === "fake" && env.NODE_ENV === "production")
    ctx.addIssue({ code: "custom", path: ["AI_PROVIDER"], message: "fake is not allowed in production" });
  if (env.AI_PROVIDER !== "gemini") return;
  for (const key of ["GEMINI_API_KEY", "VOYAGE_API_KEY"] as const) {
    if (!env[key]) ctx.addIssue({ code: "custom", path: [key], message: "required when AI_PROVIDER is gemini" });
  }
});
export type ApiConfig = z.infer<typeof ApiConfigSchema>;

/** Parses the environment. A failure names the variables at fault and never prints their values. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  const parsed = ApiConfigSchema.safeParse(withoutEmpty(env));
  if (parsed.success) return parsed.data;
  const names = [...new Set(parsed.error.issues.map((issue) => issue.path.join(".")))];
  console.error(`Invalid or missing environment variables: ${names.join(", ")}`);
  process.exit(1);
}
