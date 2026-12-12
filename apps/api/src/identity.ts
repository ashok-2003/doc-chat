import { randomUUID } from "node:crypto";
import { ensureUser } from "@doc-chat/db";
import type { Request, RequestHandler } from "express";
import type { Pool } from "pg";
import { z } from "zod";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      userId: string;
    }
  }
}

export const COOKIE_NAME = "dc_uid";
const MAX_AGE_MS = 400 * 24 * 60 * 60 * 1000;
const Uuid = z.uuid();

/**
 * Every visitor is a demo user named by a signed cookie. Only a validly signed uuid is accepted; anything else
 * (missing, unsigned, tampered) gets a fresh user. Needs cookie-parser with the signing secret mounted before it.
 */
export function requireUser(
  pool: Pool,
  opts: { secure: boolean; beforeCreate?: (req: Request) => Promise<void> },
): RequestHandler {
  return async (req, res, next) => {
    try {
      const signed: unknown = req.signedCookies?.[COOKIE_NAME];
      let userId = Uuid.safeParse(signed).success ? (signed as string) : undefined;
      if (!userId) {
        // Only here, where a user would be created: a refusal mints no user and sets no cookie.
        await opts.beforeCreate?.(req);
        userId = randomUUID();
        res.cookie(COOKIE_NAME, userId, {
          signed: true,
          httpOnly: true,
          secure: opts.secure,
          sameSite: "lax",
          maxAge: MAX_AGE_MS,
          path: "/",
        });
      }
      await ensureUser(pool, userId);
      req.userId = userId;
      next();
    } catch (error) {
      next(error);
    }
  };
}
