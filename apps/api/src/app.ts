import { ERROR_MESSAGES } from "@doc-chat/shared";
import cookieParser from "cookie-parser";
import express from "express";
import { pino } from "pino";
import type { AppDeps } from "./deps.js";
import { errorHandler } from "./errors.js";
import { requireUser as createRequireUser } from "./identity.js";
import { chain, createLimits, onlyWhen } from "./limits/middleware.js";
import { originCheck } from "./origin-check.js";
import { ASK_PATH, chatRouter } from "./routes/chat.js";
import { documentsRouter, versionsRouter } from "./routes/documents.js";
import { healthRouter } from "./routes/health.js";
import { meRouter } from "./routes/me.js";
import { sourceRouter } from "./routes/source.js";
import { staticSite } from "./static-site.js";
import { usageRouter } from "./routes/usage.js";

export type AppOptions = {
  /** The website's static export. When set, it is served at / after every /api route (one-process deploy). */
  staticDir?: string;
};

export function createApp(
  deps: AppDeps,
  log = pino({ level: process.env.LOG_LEVEL ?? "info" }),
  opts: AppOptions = {},
): express.Express {
  const { config } = deps;
  const app = express();
  // trust proxy stays off: X-Forwarded-For is client-controlled. The client IP comes from clientIp() (see client-ip.ts).
  app.disable("x-powered-by");

  app.use(originCheck(config.APP_ORIGIN));
  app.use(express.json({ limit: "64kb" }));
  app.use(cookieParser(config.COOKIE_SECRET));
  app.use("/api/health", healthRouter);
  // Everything below /api (even unknown paths) counts against the per-IP window; health is answered above and does not.
  const limits = createLimits(deps.redis, log, config);
  app.use("/api", limits.perIp);
  // Identity is per route group, never global: a request that reaches no route (bots, typos) must not mint a user.
  // Later tasks mount their routers the same way: app.use("/api/documents", requireUser, documentsRouter).
  // Order: per-IP, then (only when a user would be minted) new-user per IP, then per-user, then the route's own limit.
  const requireUser = chain(
    createRequireUser(deps.pool, { secure: config.NODE_ENV === "production", beforeCreate: limits.newUser }),
    limits.perUser,
  );
  const isUpload = (req: express.Request) => req.method === "POST";
  const isAsk = (req: express.Request) => req.method === "POST" && req.route?.path === ASK_PATH;
  app.use("/api/me", requireUser, meRouter);
  app.use("/api/usage", usageRouter(deps, requireUser, log));
  // These routers put requireUser on each route, so an unknown path under them mints no user.
  app.use("/api/conversations", chatRouter(deps, chain(requireUser, onlyWhen(isAsk, limits.ask)), log));
  app.use("/api/sources", sourceRouter(deps, requireUser));
  // Documents put requireUser on each exact route, so an unknown subpath under /api/documents mints no user.
  app.use("/api/versions", versionsRouter(deps, requireUser, log));
  app.use("/api/documents", documentsRouter(deps, chain(requireUser, onlyWhen(isUpload, limits.upload)), log));

  // /api is closed by its own 404 so an unknown API path is JSON, never the page.
  app.use("/api", (_req, res) => {
    res.status(404).json({ code: "not_found", message: ERROR_MESSAGES.not_found });
  });
  if (opts.staticDir)
    app.use(staticSite(opts.staticDir, { objectStore: config.S3_PUBLIC_ENDPOINT || config.S3_ENDPOINT }));

  app.use((_req, res) => {
    res.status(404).json({ code: "not_found", message: ERROR_MESSAGES.not_found });
  });
  app.use(errorHandler(log));
  return app;
}
