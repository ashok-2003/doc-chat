import { ERROR_MESSAGES } from "@doc-chat/shared";
import cookieParser from "cookie-parser";
import express from "express";
import { pino } from "pino";
import type { AppDeps } from "./deps.js";
import { errorHandler } from "./errors.js";
import { requireUser as createRequireUser } from "./identity.js";
import { originCheck } from "./origin-check.js";
import { chatRouter } from "./routes/chat.js";
import { documentsRouter } from "./routes/documents.js";
import { healthRouter } from "./routes/health.js";
import { meRouter } from "./routes/me.js";
import { sourceRouter } from "./routes/source.js";

export function createApp(deps: AppDeps, log = pino({ level: process.env.LOG_LEVEL ?? "info" })): express.Express {
  const { config } = deps;
  const app = express();
  app.set("trust proxy", 1);
  app.disable("x-powered-by");

  app.use(originCheck(config.APP_ORIGIN));
  app.use(express.json({ limit: "64kb" }));
  app.use(cookieParser(config.COOKIE_SECRET));
  app.use("/api/health", healthRouter);
  // Identity is per route group, never global: a request that reaches no route (bots, typos) must not mint a user.
  // Later tasks mount their routers the same way: app.use("/api/documents", requireUser, documentsRouter).
  const requireUser = createRequireUser(deps.pool, { secure: config.NODE_ENV === "production" });
  app.use("/api/me", requireUser, meRouter);
  // These routers put requireUser on each route, so an unknown path under them mints no user.
  app.use("/api/conversations", chatRouter(deps, requireUser, log));
  app.use("/api/sources", sourceRouter(deps, requireUser));
  // Documents put requireUser on each exact route, so an unknown subpath under /api/documents mints no user.
  app.use("/api/documents", documentsRouter(deps, requireUser, log));

  app.use((_req, res) => {
    res.status(404).json({ code: "not_found", message: ERROR_MESSAGES.not_found });
  });
  app.use(errorHandler(log));
  return app;
}
