import { describe, expect, it } from "vitest";
import { cspFor, securityHeaders } from "../src/security-headers.js";

const directive = (csp: string, name: string): string[] =>
  csp
    .split(";")
    .map((d) => d.trim())
    .find((d) => d.startsWith(`${name} `))
    ?.split(/\s+/)
    .slice(1) ?? [];

describe("security headers", () => {
  const csp = cspFor({ objectStore: "https://acct.r2.cloudflarestorage.com/some/path", dev: false });

  it("allows the app's own origin and nothing else by default", () => {
    expect(directive(csp, "default-src")).toEqual(["'self'"]);
    expect(directive(csp, "script-src")).not.toContain("'unsafe-eval'");
  });
  it("lets the PDF panel fetch from the object store origin (path dropped) and run the pdf.js worker", () => {
    expect(directive(csp, "connect-src")).toEqual(["'self'", "https://acct.r2.cloudflarestorage.com"]);
    expect(directive(csp, "worker-src")).toEqual(["'self'", "blob:"]);
    expect(directive(csp, "script-src")).toContain("'wasm-unsafe-eval'");
  });
  it("forbids framing, plugins and foreign form posts or base tags", () => {
    expect(directive(csp, "frame-ancestors")).toEqual(["'none'"]);
    expect(directive(csp, "object-src")).toEqual(["'none'"]);
    expect(directive(csp, "base-uri")).toEqual(["'self'"]);
    expect(directive(csp, "form-action")).toEqual(["'self'"]);
  });
  it("ignores an object store value that is not an http(s) origin", () => {
    expect(directive(cspFor({ objectStore: "javascript:alert(1)", dev: false }), "connect-src")).toEqual(["'self'"]);
    expect(directive(cspFor({ objectStore: "not a url", dev: false }), "connect-src")).toEqual(["'self'"]);
  });
  it("allows eval and the local object store only in development", () => {
    const dev = cspFor({ dev: true });
    expect(directive(dev, "script-src")).toContain("'unsafe-eval'");
    expect(directive(dev, "connect-src")).toContain("http://localhost:*");
  });
  it("sends the other headers on every path", () => {
    const [rule] = securityHeaders({ dev: false });
    expect(rule?.source).toBe("/:path*");
    const h = Object.fromEntries(rule!.headers.map((x) => [x.key, x.value]));
    expect(h["X-Content-Type-Options"]).toBe("nosniff");
    expect(h["Referrer-Policy"]).toBe("strict-origin-when-cross-origin");
    expect(h["Permissions-Policy"]).toBe("camera=(), microphone=(), geolocation=(), payment=(), usb=()");
    expect(h["Content-Security-Policy"]).toContain("frame-ancestors 'none'");
  });
  it("sends Strict-Transport-Security in production only", () => {
    const value = (dev: boolean) =>
      securityHeaders({ dev })[0]!.headers.find((x) => x.key === "Strict-Transport-Security")?.value;
    expect(value(false)).toBe("max-age=31536000; includeSubDomains");
    expect(value(true)).toBeUndefined();
  });
});
