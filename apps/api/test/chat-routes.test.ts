// The conversation, ask (SSE) and source routes over HTTP: the stream's contract, row-level security on ids from the
// URL, client disconnects, and logs that never carry the user's text.
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createFakeProviders, type OnUsage, type Providers } from "@doc-chat/ai";
import { listMessages, withUser } from "@doc-chat/db";
import {
  ApiErrorSchema,
  ERROR_MESSAGES,
  MessageDtoSchema,
  SourceDtoSchema,
  SseEventSchema,
  type SseEvent,
} from "@doc-chat/shared";
import type { Response as ExpressResponse } from "express";
import { pino } from "pino";
import request from "supertest";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { openSse, PING_INTERVAL_MS } from "../src/chat/sse.js";
import { buildTestApp } from "./helpers.js";
import { LEAVE, seedDocument, TERMINATION, WAIVER } from "./seed.js";

type Prompt = { system: string; user: string };
const prompts: Prompt[] = [];
const recordingAi = (onUsage: OnUsage): Providers => {
  const base = createFakeProviders({ onUsage });
  return {
    ...base,
    generator: {
      streamAnswer: (p, signal) => {
        prompts.push(p);
        return base.generator.streamAnswer(p, signal);
      },
      answer: base.generator.answer,
    },
  };
};

const { app, pool, close } = buildTestApp({}, { ai: recordingAi });
afterAll(close);

/** The `dc_uid=...` pair from a response's Set-Cookie header. */
const cookieOf = (r: request.Response): string => String(r.headers["set-cookie"]?.[0]).split(";")[0]!;

async function newUser(on = app) {
  const r = await request(on).get("/api/me");
  return { userId: r.body.userId as string, cookie: cookieOf(r) };
}

/** A user with an MSA (PDF) and a handbook (Markdown). */
async function userWithDocuments(on = app) {
  const user = await newUser(on);
  const msa = await seedDocument(pool, user.userId, {
    title: "Acme MSA",
    chunks: [{ content: `${TERMINATION} ${WAIVER}`, pageStart: 41, headingPath: ["Termination"] }],
  });
  const handbook = await seedDocument(pool, user.userId, {
    title: "Handbook",
    mime: "text/markdown",
    chunks: [{ content: LEAVE, pageStart: null, headingPath: ["Leave"] }],
  });
  return { ...user, msa, handbook };
}

async function newConversation(cookie: string, on = app): Promise<string> {
  const r = await request(on).post("/api/conversations").set("Cookie", cookie).send({});
  expect(r.status).toBe(201);
  return r.body.id as string;
}

/** Every `data:` frame of a text/event-stream body, validated; comment lines (pings) are skipped. */
function eventsOf(body: string): SseEvent[] {
  return body
    .split("\n\n")
    .map((frame) =>
      frame
        .split("\n")
        .filter((line) => line.startsWith("data: "))
        .map((line) => line.slice(6))
        .join("\n"),
    )
    .filter((data) => data !== "")
    .map((data) => SseEventSchema.parse(JSON.parse(data)));
}

/** A superagent parser that keeps the raw body as text (it hands parsers the Node response stream). */
const asText = (res: request.Response, done: (err: Error | null, body: string) => void) => {
  const stream = res as unknown as http.IncomingMessage;
  let body = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => (body += chunk));
  stream.on("end", () => done(null, body));
};

function askOver(on: typeof app, cookie: string, conversationId: string, body: object) {
  return request(on)
    .post(`/api/conversations/${conversationId}/ask`)
    .set("Cookie", cookie)
    .send(body)
    .buffer(true)
    .parse(asText);
}

describe("conversations", () => {
  it("creates a conversation (titled New chat unless given a title) and lists the user's own, newest first", async () => {
    const a = await newUser();
    const first = await newConversation(a.cookie);
    const titled = await request(app).post("/api/conversations").set("Cookie", a.cookie).send({ title: " Fees " });
    const b = await newUser();
    await newConversation(b.cookie);

    const r = await request(app).get("/api/conversations").set("Cookie", a.cookie);
    expect(r.status).toBe(200);
    expect(r.body.conversations.map((c: { id: string; title: string }) => [c.id, c.title])).toEqual([
      [titled.body.id, "Fees"],
      [first, "New chat"],
    ]);
  });

  it("an unknown path under /api/conversations is a 404 that mints no user", async () => {
    const connect = vi.spyOn(pool, "connect");
    try {
      const r = await request(app).get("/api/conversations/a/b/c");
      expect(r.status).toBe(404);
      expect(r.headers["set-cookie"]).toBeUndefined();
      expect(connect).not.toHaveBeenCalled();
    } finally {
      connect.mockRestore();
    }
  });
});

describe("ask over SSE", () => {
  it("SSE route streams events and saves the answer", async () => {
    const user = await userWithDocuments();
    const id = await newConversation(user.cookie);

    const r = await askOver(app, user.cookie, id, { question: "termination fee" });
    expect(r.status).toBe(200);
    expect(r.headers["content-type"]).toMatch(/^text\/event-stream/);
    expect(r.headers["cache-control"]).toBe("no-cache, no-transform");
    expect(r.headers["x-accel-buffering"]).toBe("no");
    const events = eventsOf(r.body as string);
    expect(events.map((e) => e.type)).toEqual(["progress", "progress", "citation", "claim", "done"]);
    expect(events[3]).toMatchObject({ type: "claim", text: TERMINATION, citations: [1] });
    const done = events.at(-1)!;
    expect(done).toMatchObject({ type: "done", status: "answered", partlySearchable: [] });

    const m = await request(app).get(`/api/conversations/${id}/messages`).set("Cookie", user.cookie);
    expect(m.status).toBe(200);
    const messages = m.body.messages.map((x: unknown) => MessageDtoSchema.parse(x));
    expect(messages.map((x: { role: string; status: string }) => [x.role, x.status])).toEqual([
      ["user", "complete"],
      ["assistant", "answered"],
    ]);
    expect(messages[0]).toMatchObject({ text: "termination fee" });
    expect(messages[1]).toMatchObject({
      id: done.type === "done" ? done.messageId : "",
      claims: [{ text: TERMINATION, citations: [1] }],
      citations: [{ n: 1, documentId: user.msa.documentId, available: true, flagged: false }],
    });
  });

  it("an empty document selection asks all documents", async () => {
    const user = await userWithDocuments();
    const id = await newConversation(user.cookie);
    const r = await askOver(app, user.cookie, id, { question: "termination fee", documentIds: [] });
    expect(eventsOf(r.body as string).at(-1)).toMatchObject({ type: "done", status: "answered" });
  });

  it("a follow-up gets the earlier turns as labelled history", async () => {
    const user = await userWithDocuments();
    const id = await newConversation(user.cookie);
    await askOver(app, user.cookie, id, { question: "termination fee" });
    prompts.length = 0;
    await askOver(app, user.cookie, id, { question: "and the waiver?" });

    expect(prompts).toHaveLength(1);
    expect(prompts[0]!.user).toMatch(
      new RegExp(
        `Earlier conversation[^\\n]*\\nUser: termination fee\\nAssistant: ${TERMINATION.replace(/[$.]/g, "\\$&")}`,
      ),
    );
  });

  it("rejects an invalid question before streaming and saves nothing", async () => {
    const user = await newUser();
    const id = await newConversation(user.cookie);
    const r = await request(app)
      .post(`/api/conversations/${id}/ask`)
      .set("Cookie", user.cookie)
      .send({ question: "   " });
    expect(r.status).toBe(400);
    expect(ApiErrorSchema.parse(r.body).code).toBe("invalid_request");
    expect(await withUser(pool, user.userId, (tx) => listMessages(tx, id))).toEqual([]);
  });

  it("conversation ids from the URL go through row-level security: another user's id is a 404", async () => {
    const owner = await userWithDocuments();
    const id = await newConversation(owner.cookie);
    const intruder = await newUser();

    const read = await request(app).get(`/api/conversations/${id}/messages`).set("Cookie", intruder.cookie);
    expect(read.status).toBe(404);
    expect(read.body).toEqual({ code: "not_found", message: ERROR_MESSAGES.not_found });
    const asked = await request(app)
      .post(`/api/conversations/${id}/ask`)
      .set("Cookie", intruder.cookie)
      .send({ question: "termination fee" });
    expect(asked.status).toBe(404);
    expect(asked.headers["content-type"]).toMatch(/json/);
    expect(await withUser(pool, owner.userId, (tx) => listMessages(tx, id))).toEqual([]);

    const notUuid = await request(app).get("/api/conversations/not-a-uuid/messages").set("Cookie", owner.cookie);
    expect(notUuid.status).toBe(404);
  });

  it("an unexpected failure ends the stream with an internal error event, and the logs carry no user text", async () => {
    const lines: string[] = [];
    const log = pino({ level: "info" }, { write: (s: string) => void lines.push(s) });
    const broken = buildTestApp(
      {},
      {
        log,
        ai: (onUsage) => ({
          ...createFakeProviders({ onUsage }),
          embedder: {
            model: "fake-embedding",
            embedDocuments: async () => [],
            embedQuery: async () => {
              throw new Error("embedding service down for: secret question text");
            },
          },
        }),
      },
    );
    try {
      const user = await newUser(broken.app);
      const id = await newConversation(user.cookie, broken.app);
      const r = await askOver(broken.app, user.cookie, id, { question: "secret question text" });

      expect(eventsOf(r.body as string)).toEqual([
        expect.objectContaining({ type: "progress", stage: "searching" }),
        { type: "error", code: "internal", message: ERROR_MESSAGES.internal },
      ]);
      const [, answer] = await withUser(broken.pool, user.userId, (tx) => listMessages(tx, id));
      expect(answer).toMatchObject({ role: "assistant", status: "failed", claims: [] });
      const logged = lines.join("\n");
      expect(logged).toContain("answer failed");
      expect(logged).not.toContain("secret question");
    } finally {
      await broken.close();
    }
  });

  it("a client that disconnects mid-answer aborts generation; the answer is saved as interrupted", async () => {
    let generatorSignal: AbortSignal | undefined;
    const claim = (text: string) => ({ text, citations: [{ source: "S1", quote: text }] });
    const first = JSON.stringify(claim(TERMINATION));
    const slow = buildTestApp(
      {},
      {
        ai: (onUsage) => ({
          ...createFakeProviders({ onUsage }),
          generator: {
            async *streamAnswer(_p, signal) {
              generatorSignal = signal;
              yield `{"claims":[${first},`;
              // The second claim never comes until the client is gone.
              await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
              signal.throwIfAborted();
            },
            answer: async () => "{}",
          },
        }),
      },
    );
    const server = slow.app.listen(0);
    try {
      const user = await newUser(slow.app);
      await seedDocument(slow.pool, user.userId, {
        title: "Acme MSA",
        chunks: [{ content: `${TERMINATION} ${WAIVER}`, headingPath: ["Termination"] }],
      });
      const id = await newConversation(user.cookie, slow.app);
      const { port } = server.address() as AddressInfo;

      await new Promise<void>((resolve, reject) => {
        const req = http.request(
          {
            port,
            method: "POST",
            path: `/api/conversations/${id}/ask`,
            headers: { "Content-Type": "application/json", Cookie: user.cookie },
          },
          (res) => {
            let body = "";
            res.setEncoding("utf8");
            res.on("data", (chunk: string) => {
              body += chunk;
              if (body.includes('"type":"claim"')) {
                req.destroy();
                resolve();
              }
            });
          },
        );
        req.on("error", (error: NodeJS.ErrnoException) => {
          if (error.code !== "ECONNRESET") reject(error);
        });
        req.end(JSON.stringify({ question: "termination fee" }));
      });

      await vi.waitFor(
        async () => {
          const [, answer] = await withUser(slow.pool, user.userId, (tx) => listMessages(tx, id));
          expect(answer).toMatchObject({ status: "interrupted", claims: [{ text: TERMINATION }] });
        },
        { timeout: 5_000, interval: 50 },
      );
      expect(generatorSignal?.aborted).toBe(true);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      await slow.close();
    }
  });
});

describe("sources", () => {
  it("source route refuses another user's version", async () => {
    const owner = await userWithDocuments();
    const path = `/api/sources/${owner.msa.versionId}/${owner.msa.hashes[0]}`;

    const own = await request(app).get(path).set("Cookie", owner.cookie);
    expect(own.status).toBe(200);
    expect(SourceDtoSchema.parse(own.body)).toEqual({
      text: `${TERMINATION} ${WAIVER}`,
      prefix: "Acme MSA",
      pageStart: 41,
      pageEnd: 41,
      headingPath: ["Termination"],
      flagged: false,
      mime: "application/pdf",
      fileUrl: `memory://${owner.msa.fileKey}?expires=300`,
    });

    const intruder = await newUser();
    const theirs = await request(app).get(path).set("Cookie", intruder.cookie);
    expect(theirs.status).toBe(404);
    expect(theirs.body).toEqual({ code: "not_found", message: ERROR_MESSAGES.not_found });
  });

  it("gives no file link for a non-PDF or a version that is not active, and 404 for a chunk that is gone", async () => {
    const user = await userWithDocuments();
    const md = await request(app)
      .get(`/api/sources/${user.handbook.versionId}/${user.handbook.hashes[0]}`)
      .set("Cookie", user.cookie);
    expect(md.body).toMatchObject({ text: LEAVE, mime: "text/markdown", pageStart: null, fileUrl: null });

    const draft = await seedDocument(pool, user.userId, {
      title: "Draft",
      active: false,
      status: "indexing",
      chunks: [{ content: "Draft terms." }],
    });
    const inactive = await request(app)
      .get(`/api/sources/${draft.versionId}/${draft.hashes[0]}`)
      .set("Cookie", user.cookie);
    expect(inactive.body).toMatchObject({ text: "Draft terms.", fileUrl: null });

    // A replaced version loses its chunks: its citations no longer open.
    await withUser(pool, user.userId, (tx) =>
      tx.client.query("DELETE FROM version_chunks WHERE version_id = $1", [user.msa.versionId]),
    );
    const gone = await request(app)
      .get(`/api/sources/${user.msa.versionId}/${user.msa.hashes[0]}`)
      .set("Cookie", user.cookie);
    expect(gone.status).toBe(404);
    const badId = await request(app).get(`/api/sources/not-a-uuid/${user.msa.hashes[0]}`).set("Cookie", user.cookie);
    expect(badId.status).toBe(404);
  });
});

describe("openSse", () => {
  afterEach(() => vi.useRealTimers());

  /** A stand-in for Express's Response with just what openSse uses. */
  function fakeResponse() {
    const listeners = new Map<string, () => void>();
    const res = {
      writes: [] as string[],
      headers: {} as Record<string, string>,
      statusCode: 0,
      writableEnded: false,
      destroyed: false,
      status(code: number) {
        res.statusCode = code;
        return res;
      },
      set(h: Record<string, string>) {
        Object.assign(res.headers, h);
        return res;
      },
      flushHeaders: vi.fn(),
      write(text: string) {
        res.writes.push(text);
        return true;
      },
      end() {
        res.writableEnded = true;
      },
      on(event: string, fn: () => void) {
        listeners.set(event, fn);
        return res;
      },
      fire: (event: string) => listeners.get(event)?.(),
    };
    return res;
  }

  it("flushes headers at once, pings every 15 s until ended, and frames events as data lines", () => {
    vi.useFakeTimers();
    const res = fakeResponse();
    const stream = openSse(res as unknown as ExpressResponse, () => {});
    expect(res.flushHeaders).toHaveBeenCalledOnce();
    expect(res.headers).toMatchObject({ "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" });

    vi.advanceTimersByTime(PING_INTERVAL_MS);
    expect(res.writes).toEqual([": ping\n\n"]);
    stream.send({ type: "progress", stage: "searching", message: "Searching your documents…" });
    expect(res.writes[1]).toBe(
      `data: {"type":"progress","stage":"searching","message":"Searching your documents…"}\n\n`,
    );

    stream.end();
    vi.advanceTimersByTime(PING_INTERVAL_MS * 3);
    expect(res.writes).toHaveLength(2);
    expect(res.writableEnded).toBe(true);
  });

  it("reports a client that left before the end and writes nothing more", () => {
    vi.useFakeTimers();
    const res = fakeResponse();
    const gone = vi.fn();
    const stream = openSse(res as unknown as ExpressResponse, gone);
    res.fire("close");
    expect(gone).toHaveBeenCalledOnce();

    stream.send({ type: "progress", stage: "writing", message: "Writing the answer…" });
    vi.advanceTimersByTime(PING_INTERVAL_MS * 2);
    stream.end();
    expect(res.writes).toEqual([]);
    expect(res.writableEnded).toBe(false);
  });

  it("reports a client that left before the stream opened (while the question was saved)", () => {
    vi.useFakeTimers();
    const res = fakeResponse();
    res.destroyed = true;
    const gone = vi.fn();
    const stream = openSse(res as unknown as ExpressResponse, gone);
    expect(gone).toHaveBeenCalledOnce();

    stream.send({ type: "progress", stage: "searching", message: "Searching your documents…" });
    vi.advanceTimersByTime(PING_INTERVAL_MS * 2);
    stream.end();
    expect(res.writes).toEqual([]);
  });
});
