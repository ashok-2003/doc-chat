import { withUser } from "@doc-chat/db";
import request from "supertest";
import { afterAll, describe, expect, it, vi } from "vitest";
import { buildTestApp } from "./helpers.js";

const { app, pool, close } = buildTestApp();
afterAll(close);

/** The `dc_uid=...` pair from a response's Set-Cookie header. */
const cookieOf = (r: request.Response): string => String(r.headers["set-cookie"]?.[0]).split(";")[0]!;

async function meWithNewCookie() {
  const r = await request(app).get("/api/me");
  return { userId: r.body.userId as string, cookie: cookieOf(r) };
}

describe("identity", () => {
  it("first call creates a user and sets a signed httpOnly cookie", async () => {
    const r = await request(app).get("/api/me");
    expect(r.status).toBe(200);
    expect(r.headers["set-cookie"]?.[0]).toMatch(/dc_uid=s%3A.*HttpOnly.*SameSite=Lax/s);
    expect(r.headers["set-cookie"]?.[0]).toMatch(/Max-Age=34560000/);
    expect(r.headers["set-cookie"]?.[0]).not.toMatch(/Secure/);
    const rows = await withUser(
      pool,
      r.body.userId,
      async ({ client }) => (await client.query("select id from users")).rows,
    );
    expect(rows).toEqual([{ id: r.body.userId }]);
  });

  it("same cookie, same user, and no new cookie", async () => {
    const a = await meWithNewCookie();
    const r = await request(app).get("/api/me").set("Cookie", a.cookie);
    expect(r.body.userId).toBe(a.userId);
    expect(r.headers["set-cookie"]).toBeUndefined();
  });

  it("forged cookie gets a new empty user", async () => {
    const a = await meWithNewCookie();
    const unsigned = await request(app).get("/api/me").set("Cookie", `dc_uid=${a.userId}`);
    expect(unsigned.body.userId).not.toBe(a.userId);
    expect(unsigned.headers["set-cookie"]).toBeDefined();

    const tampered = a.cookie.replace(/.$/, (c) => (c === "A" ? "B" : "A"));
    const t = await request(app).get("/api/me").set("Cookie", tampered);
    expect(t.body.userId).not.toBe(a.userId);

    const signedGarbage = `dc_uid=${encodeURIComponent("s:not-a-uuid.xyz")}`;
    const g = await request(app).get("/api/me").set("Cookie", signedGarbage);
    expect(g.body.userId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("marks the cookie Secure in production", async () => {
    const prod = buildTestApp({ NODE_ENV: "production" });
    try {
      const r = await request(prod.app).get("/api/me");
      expect(r.headers["set-cookie"]?.[0]).toMatch(/Secure/);
    } finally {
      await prod.close();
    }
  });

  it("an unknown path gets 404 with no cookie and mints no user", async () => {
    // RLS hides every users row from app_runtime, so prove "no user minted" by there being no database use at all.
    const connect = vi.spyOn(pool, "connect");
    try {
      const r = await request(app).get("/api/nope");
      expect(r.status).toBe(404);
      expect(r.headers["set-cookie"]).toBeUndefined();
      expect(connect).not.toHaveBeenCalled();
    } finally {
      connect.mockRestore();
    }
  });

  it("health does not create a user or set a cookie", async () => {
    const r = await request(app).get("/api/health");
    expect(r.body).toEqual({ ok: true });
    expect(r.headers["set-cookie"]).toBeUndefined();
    expect(r.headers["x-powered-by"]).toBeUndefined();
  });
});
