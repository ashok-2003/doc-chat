// The website's static export, served by the API from one origin: /api/* is matched first, the page carries the security
// headers, and the API's own responses (JSON, the SSE stream) are untouched.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cspFor, securityHeaders } from "@doc-chat/shared";
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { buildTestApp } from "./helpers.js";

const OBJECT_STORE = "https://acct.r2.cloudflarestorage.com";
const dir = mkdtempSync(join(tmpdir(), "static-site-"));
mkdirSync(join(dir, "_next", "static"), { recursive: true });
writeFileSync(join(dir, "index.html"), "<!doctype html><title>Doc Chat</title>");
writeFileSync(join(dir, "_next", "static", "a.js"), "console.log(1)");

const { app, close } = buildTestApp({ S3_ENDPOINT: OBJECT_STORE }, { staticDir: dir });
afterAll(async () => {
  await close();
  rmSync(dir, { recursive: true, force: true });
});

describe("static site", () => {
  it("serves index.html at / with the CSP and the other security headers", async () => {
    const r = await request(app).get("/");
    expect(r.status).toBe(200);
    expect(r.headers["content-type"]).toMatch(/^text\/html/);
    expect(r.text).toContain("Doc Chat");
    expect(r.headers["content-security-policy"]).toBe(cspFor({ objectStore: OBJECT_STORE, dev: false }));
    for (const { key, value } of securityHeaders({ objectStore: OBJECT_STORE, dev: false })[0]!.headers)
      expect(r.headers[key.toLowerCase()]).toBe(value);
  });

  it("serves hashed assets with an immutable cache header", async () => {
    const r = await request(app).get("/_next/static/a.js");
    expect(r.status).toBe(200);
    expect(r.headers["cache-control"]).toMatch(/immutable/);
    expect(r.headers["cache-control"]).toMatch(/max-age=31536000/);
  });

  it("does not let the page be cached for long", async () => {
    const r = await request(app).get("/");
    expect(r.headers["cache-control"]).toBe("no-cache");
  });

  it("an unknown /api path is the API's JSON 404, not HTML", async () => {
    const r = await request(app).get("/api/does-not-exist");
    expect(r.status).toBe(404);
    expect(r.headers["content-type"]).toMatch(/^application\/json/);
    expect(r.body).toMatchObject({ code: "not_found" });
  });

  it("/api/health is JSON and carries no page security headers", async () => {
    const r = await request(app).get("/api/health");
    expect(r.status).toBe(200);
    expect(r.headers["content-type"]).toMatch(/^application\/json/);
    expect(r.headers["content-security-policy"]).toBeUndefined();
  });

  it("an unknown file is a 404, and a path outside the directory is not served", async () => {
    expect((await request(app).get("/missing.js")).status).toBe(404);
    expect((await request(app).get("/..%2f..%2fetc/passwd")).status).toBe(404);
  });

  it("only GET and HEAD reach the files", async () => {
    expect((await request(app).post("/")).status).toBe(404);
  });

  it("the SSE route's headers are unchanged when the static mount is on", async () => {
    const user = await request(app).get("/api/me");
    const cookie = String(user.headers["set-cookie"]?.[0]).split(";")[0]!;
    const conversation = await request(app).post("/api/conversations").set("Cookie", cookie).send({});
    const r = await request(app)
      .post(`/api/conversations/${conversation.body.id as string}/ask`)
      .set("Cookie", cookie)
      .send({ question: "termination fee" })
      .buffer(true)
      .parse((res, done) => {
        res.on("data", () => {});
        res.on("end", () => done(null, ""));
      });
    expect(r.status).toBe(200);
    expect(r.headers["content-type"]).toMatch(/^text\/event-stream/);
    expect(r.headers["cache-control"]).toBe("no-cache, no-transform");
    expect(r.headers["x-accel-buffering"]).toBe("no");
    expect(r.headers["content-security-policy"]).toBeUndefined();
  });
});
