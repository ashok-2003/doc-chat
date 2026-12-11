import { ApiErrorSchema, ERROR_MESSAGES } from "@doc-chat/shared";
import express from "express";
import { pino } from "pino";
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { HttpError, errorHandler } from "../src/errors.js";
import { APP_ORIGIN, buildTestApp } from "./helpers.js";

const lines: string[] = [];
const log = pino({ level: "info" }, { write: (line: string) => void lines.push(line) });

const probe = express();
probe.use(express.json());
probe.get("/limited", () => {
  throw new HttpError(429, "rate_limited", 12);
});
probe.get("/missing", () => {
  throw new HttpError(404, "not_found");
});
probe.get("/zod", () => {
  z.object({ q: z.string() }).parse({ q: 5 });
});
probe.get("/db", () => {
  // Shaped like a Drizzle/pg error: the message carries the SQL parameters.
  throw Object.assign(new Error('insert into "messages" values ($1) -- params: my secret question'), {
    name: "DrizzleQueryError",
    code: "23505",
  });
});
probe.post("/echo", (_req, res) => res.json({}));
probe.use(errorHandler(log));

describe("error handler", () => {
  it("HttpError becomes the ApiError shape, with Retry-After when set", async () => {
    const r = await request(probe).get("/limited");
    expect(r.status).toBe(429);
    expect(r.headers["retry-after"]).toBe("12");
    expect(ApiErrorSchema.parse(r.body)).toEqual({
      code: "rate_limited",
      message: ERROR_MESSAGES.rate_limited,
      retryAfterSeconds: 12,
    });
    const nf = await request(probe).get("/missing");
    expect(nf.status).toBe(404);
    expect(nf.headers["retry-after"]).toBeUndefined();
    expect(nf.body).toEqual({ code: "not_found", message: ERROR_MESSAGES.not_found });
  });

  it("zod and malformed JSON become 400 invalid_request", async () => {
    const z400 = await request(probe).get("/zod");
    expect(z400.status).toBe(400);
    expect(z400.body).toEqual({ code: "invalid_request", message: ERROR_MESSAGES.invalid_request });
    const bad = await request(probe).post("/echo").set("Content-Type", "application/json").send("{nope");
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe("invalid_request");
  });

  it("errors use the ApiError shape and never leak stack traces or messages", async () => {
    lines.length = 0;
    const r = await request(probe).get("/db");
    expect(r.status).toBe(500);
    expect(r.body).toEqual({ code: "internal", message: ERROR_MESSAGES.internal });
    expect(JSON.stringify(r.body)).not.toMatch(/secret|DrizzleQueryError|\bat /);
    const logged = lines.join("\n");
    expect(logged).toContain("23505");
    expect(logged).toContain("DrizzleQueryError");
    expect(logged).toContain("GET /db");
    expect(logged).not.toMatch(/secret question|insert into|stack/);
  });
});

describe("app", () => {
  const { app, close } = buildTestApp();
  afterAll(close);

  it("rejects cross-origin writes", async () => {
    const r = await request(app).post("/api/conversations").set("Origin", "https://evil.example");
    expect(r.status).toBe(403);
    expect(r.body).toEqual({ code: "forbidden_origin", message: ERROR_MESSAGES.forbidden_origin });
  });

  it("rejects Origin: null on writes", async () => {
    const r = await request(app).post("/api/conversations").set("Origin", "null");
    expect(r.status).toBe(403);
    expect(r.body.code).toBe("forbidden_origin");
  });

  it("lets writes through with the right Origin or none; reads ignore Origin", async () => {
    // Paths that exist nowhere: the origin check let the write through when it reaches the 404 handler.
    const own = await request(app).post("/api/nope").set("Origin", APP_ORIGIN);
    expect(own.status).toBe(404);
    const none = await request(app).delete("/api/nope/x");
    expect(none.status).toBe(404);
    const read = await request(app).get("/api/health").set("Origin", "https://evil.example");
    expect(read.status).toBe(200);
  });

  it("answers unknown routes with the not_found shape", async () => {
    const r = await request(app).get("/api/nope");
    expect(r.status).toBe(404);
    expect(ApiErrorSchema.parse(r.body).code).toBe("not_found");
  });

  it("rejects bodies over 64 kB", async () => {
    const r = await request(app)
      .post("/api/x")
      .send({ text: "a".repeat(70_000) });
    expect(r.status).toBe(413);
    expect(r.body.code).toBe("invalid_request");
  });
});
