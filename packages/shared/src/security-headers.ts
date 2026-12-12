// Response headers for every page (spec §16). The CSP keeps scripts and connections to the app's own origin plus the
// object store the signed PDF links point at (the source panel fetches PDFs from it with range requests).
// 'unsafe-inline' stays for scripts and styles because Next inlines its bootstrap script and the UI uses inline styles;
// there is no nonce setup, so the CSP's value here is framing, plugin, base-tag, form and connection control.

type Opts = { objectStore?: string | undefined; dev: boolean };

/** The origin of an http(s) URL, or null for anything else. */
function originOf(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const u = new URL(value);
    return u.protocol === "https:" || u.protocol === "http:" ? u.origin : null;
  } catch {
    return null;
  }
}

export function cspFor({ objectStore, dev }: Opts): string {
  const store = originOf(objectStore);
  const connect = ["'self'", ...(store ? [store] : []), ...(dev ? ["http://localhost:*", "http://127.0.0.1:*"] : [])];
  const script = ["'self'", "'unsafe-inline'", "'wasm-unsafe-eval'", ...(dev ? ["'unsafe-eval'"] : [])];
  return [
    "default-src 'self'",
    `script-src ${script.join(" ")}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    `connect-src ${connect.join(" ")}`,
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

export function securityHeaders(opts: Opts): { source: string; headers: { key: string; value: string }[] }[] {
  return [
    {
      source: "/:path*",
      headers: [
        // Production is https only; in development (plain http on localhost) the header would be ignored at best.
        ...(opts.dev ? [] : [{ key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" }]),
        { key: "Content-Security-Policy", value: cspFor(opts) },
        { key: "X-Content-Type-Options", value: "nosniff" },
        { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
        { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()" },
      ],
    },
  ];
}
