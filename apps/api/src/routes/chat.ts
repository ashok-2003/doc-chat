// Conversations: create, list, read back, and ask (an answer streamed as server-sent events). Identity is required per
// route, so a request for an unknown path under /api/conversations reaches the 404 handler without minting a user.
import { performance } from "node:perf_hooks";
import type { ChatTurn } from "@doc-chat/ai";
import {
  conversationExists,
  createConversation,
  listConversations,
  listMessages,
  renameConversationIfTitled,
  saveUserMessage,
  withUser,
} from "@doc-chat/db";
import {
  AI_BUSY_TOMORROW_MESSAGE,
  AskRequestSchema,
  ERROR_MESSAGES,
  LIMITS,
  RAG,
  type MessageDto,
} from "@doc-chat/shared";
import { Router, type Request, type RequestHandler } from "express";
import type { Logger } from "pino";
import { z } from "zod";
import { createCaches } from "../cache.js";
import { ask } from "../chat/ask.js";
import { openSse } from "../chat/sse.js";
import { conversationTitle } from "../chat/title.js";
import type { AppDeps } from "../deps.js";
import { HttpError } from "../errors.js";

/** The ask route's path; app.ts matches on it to apply the ask limits, so the two cannot drift apart. */
export const ASK_PATH = "/:id/ask";
const DEFAULT_TITLE = "New chat";
const CreateConversationSchema = z.object({ title: z.string().trim().max(LIMITS.chat.maxQuestionChars).optional() });
const Id = z.uuid();

/** The conversation id from the URL; anything that is not a uuid cannot name one, so it is a 404 like a foreign id. */
function conversationIdOf(req: Request): string {
  const parsed = Id.safeParse(req.params.id);
  if (!parsed.success) throw new HttpError(404, "not_found");
  return parsed.data;
}

/**
 * The earlier turns the generator sees: questions, and the verified claims of answers. Answers without claims
 * (insufficient, or redacted because their source was deleted) add nothing.
 */
export function historyOf(messages: MessageDto[]): ChatTurn[] {
  const turns = messages.flatMap((m): ChatTurn[] => {
    if (m.role === "user") return m.text ? [{ role: "user", text: m.text }] : [];
    return m.claims.length > 0 ? [{ role: "assistant", text: m.claims.map((c) => c.text).join(" ") }] : [];
  });
  return turns.slice(-RAG.history.messages);
}

const errorFields = (error: unknown) => {
  const e = error as { name?: unknown; code?: unknown } | null;
  return {
    errName: typeof e?.name === "string" ? e.name : "unknown",
    errCode: typeof e?.code === "string" ? e.code : undefined,
  };
};

export function chatRouter(deps: AppDeps, requireUser: RequestHandler, log: Logger): Router {
  const router = Router();
  const caches = createCaches(deps.redis, deps.config.COOKIE_SECRET, (code) => log.warn({ code }, "cache error"));
  // When the provider's daily quota is used up, no question can be answered until it opens again: new questions get an
  // HTTP 429 before anything is saved or streamed, and no call is made to find that out again. Kept in memory: each
  // process learns it from its first refused question.
  let aiPausedUntilMs = 0;

  router.post("/", requireUser, async (req, res) => {
    const { title } = CreateConversationSchema.parse(req.body ?? {});
    const conversation = await withUser(deps.pool, req.userId, (tx) => createConversation(tx, title || DEFAULT_TITLE));
    res.status(201).json(conversation);
  });

  router.get("/", requireUser, async (req, res) => {
    res.json({ conversations: await withUser(deps.pool, req.userId, listConversations) });
  });

  router.get("/:id/messages", requireUser, async (req, res) => {
    const id = conversationIdOf(req);
    const messages = await withUser(deps.pool, req.userId, async (tx) =>
      (await conversationExists(tx, id)) ? listMessages(tx, id) : null,
    );
    if (!messages) throw new HttpError(404, "not_found");
    res.json({ messages });
  });

  router.post(ASK_PATH, requireUser, async (req, res) => {
    const id = conversationIdOf(req);
    const body = AskRequestSchema.parse(req.body);
    const pausedForMs = aiPausedUntilMs - Date.now();
    if (pausedForMs > 0) throw new HttpError(429, "ai_busy", pausedForMs / 1000, AI_BUSY_TOMORROW_MESSAGE);
    // The question is saved before it is answered, with the history read just before it.
    const history = await withUser(deps.pool, req.userId, async (tx) => {
      if (!(await conversationExists(tx, id))) return null;
      const earlier = await listMessages(tx, id);
      await saveUserMessage(tx, id, body.question);
      if (earlier.length === 0)
        await renameConversationIfTitled(tx, id, DEFAULT_TITLE, conversationTitle(body.question));
      return { turns: historyOf(earlier), firstTurn: earlier.length === 0 };
    });
    if (!history) throw new HttpError(404, "not_found");

    const abort = new AbortController();
    const stream = openSse(res, () => abort.abort());
    const started = performance.now();
    try {
      const result = await ask(
        { ...deps, caches, tier: deps.config.GEMINI_TIER },
        {
          userId: req.userId,
          conversationId: id,
          question: body.question,
          documentIds: body.documentIds,
          history: history.turns,
          firstTurn: history.firstTurn,
        },
        stream.send,
        abort.signal,
      );
      if (result.busy?.retryAt) aiPausedUntilMs = result.busy.retryAt.getTime();
      log.info(
        {
          conversationId: id,
          messageId: result.messageId,
          status: result.status,
          ms: Math.round(performance.now() - started),
        },
        "answer finished",
      );
    } catch (error) {
      log.error({ ...errorFields(error), route: "POST /api/conversations/:id/ask" }, "answer failed");
      stream.send({ type: "error", code: "internal", message: ERROR_MESSAGES.internal });
    } finally {
      stream.end();
    }
  });

  return router;
}
