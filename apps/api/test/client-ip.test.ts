// Where the client IP comes from: never X-Forwarded-For; only CLIENT_IP_HEADER when set and valid; else the socket.
import type { Request } from "express";
import { Redis } from "ioredis";
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { inject } from "vitest";
import { clientIp, limitKeyOf } from "../src/client-ip.js";
import { buildTestApp } from "./helpers.js";

const req = (headers: Record<string, string | string[]>, remoteAddress = "172.18.0.7") =>
  ({ headers, socket: { remoteAddress } }) as unknown as Request;

describe("clientIp", () => {
  it("ignores X-Forwarded-For, with or without CLIENT_IP_HEADER", () => {
    expect(clientIp(req({ "x-forwarded-for": "9.9.9.9" }), {})).toBe("172.18.0.7");
    expect(clientIp(req({ "x-forwarded-for": "9.9.9.9" }), { CLIENT_IP_HEADER: "x-real-ip" })).toBe("172.18.0.7");
  });
  it("uses the first value of the configured header when it is a valid address", () => {
    const c = { CLIENT_IP_HEADER: "x-real-ip" };
    expect(clientIp(req({ "x-real-ip": "203.0.113.5" }), c)).toBe("203.0.113.5");
    expect(clientIp(req({ "x-real-ip": " 203.0.113.5 , 10.0.0.1" }), c)).toBe("203.0.113.5");
    expect(clientIp(req({ "x-real-ip": "2001:DB8::1" }), c)).toBe("2001:db8::1");
  });
  it("falls back to the socket address for a missing or invalid header, and for no config", () => {
    const c = { CLIENT_IP_HEADER: "x-real-ip" };
    expect(clientIp(req({}), c)).toBe("172.18.0.7");
    expect(clientIp(req({ "x-real-ip": "garbage" }), c)).toBe("172.18.0.7");
    expect(clientIp(req({ "x-real-ip": "999.1.1.1" }), c)).toBe("172.18.0.7");
    expect(clientIp(req({ "x-real-ip": "203.0.113.5" }), {})).toBe("172.18.0.7");
  });
  it("normalises IPv4-mapped IPv6 addresses", () => {
    expect(clientIp(req({}, "::ffff:1.2.3.4"), {})).toBe("1.2.3.4");
    expect(clientIp(req({ "x-real-ip": "::ffff:5.6.7.8" }), { CLIENT_IP_HEADER: "x-real-ip" })).toBe("5.6.7.8");
  });
  it("keys IPv6 per /64 and IPv4 per address", () => {
    expect(limitKeyOf("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).toBe(limitKeyOf("2001:db8:1:2::9"));
    expect(limitKeyOf("2001:db8:1:2::9")).not.toBe(limitKeyOf("2001:db8:1:3::9"));
    expect(limitKeyOf("1.2.3.4")).toBe("1.2.3.4");
  });
});

describe("client IP over HTTP", () => {
  const redis = new Redis(inject("redisUrl"));
  afterAll(() => redis.disconnect());
  const keys = async () => redis.keys("rl:newuser:*");

  it("unset CLIENT_IP_HEADER: a forged X-Forwarded-For is keyed on the socket address, not 9.9.9.9", async () => {
    const { app, close } = buildTestApp({ CLIENT_IP_HEADER: undefined });
    try {
      const r = await request(app).get("/api/me").set("X-Forwarded-For", "9.9.9.9").set("X-Real-IP", "9.9.9.8");
      expect(r.status).toBe(200);
      const found = await keys();
      expect(found).not.toContain("rl:newuser:9.9.9.9");
      expect(found).not.toContain("rl:newuser:9.9.9.8");
      expect(found.some((k) => /^rl:newuser:(127\.0\.0\.1|0000:0000:0000:0000::\/64)$/.test(k))).toBe(true);
    } finally {
      await close();
    }
  });

  it("CLIENT_IP_HEADER=x-real-ip: the header value is the key; garbage falls back to the socket address", async () => {
    const { app, close } = buildTestApp({ CLIENT_IP_HEADER: "x-real-ip" });
    try {
      await request(app).get("/api/me").set("X-Real-IP", "203.0.113.77").expect(200);
      expect(await keys()).toContain("rl:newuser:203.0.113.77");
      await request(app).get("/api/me").set("X-Real-IP", "not-an-ip").expect(200);
      expect(await keys()).not.toContain("rl:newuser:not-an-ip");
    } finally {
      await close();
    }
  });
});
