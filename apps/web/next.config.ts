import type { NextConfig } from "next";
import { securityHeaders } from "./lib/security-headers";

const config: NextConfig = {
  // Compression would buffer the proxied SSE stream (the API also sends Cache-Control: no-cache, no-transform).
  compress: false,
  // @doc-chat/shared ships TypeScript source.
  transpilePackages: ["@doc-chat/shared"],
  // The shared package imports "./x.js" for "./x.ts" (NodeNext); webpack needs to be told, Turbopack cannot do it yet.
  webpack(config) {
    config.resolve.extensionAlias = { ".js": [".ts", ".tsx", ".js"] };
    return config;
  },
  // The /api rewrite proxies uploads (up to 25 MB, then inspection) and the answer stream; Next's default proxy
  // timeout is 30 s, which cuts off a slow upload. The api enforces its own receive deadline.
  experimental: { proxyTimeout: 120_000 },
  // Read when the config loads (build for `next start`): the signed PDF links point at the object store.
  async headers() {
    return securityHeaders({
      objectStore: process.env.S3_PUBLIC_ENDPOINT || process.env.S3_ENDPOINT,
      dev: process.env.NODE_ENV === "development",
    });
  },
  async rewrites() {
    return [{ source: "/api/:path*", destination: `${process.env.API_URL ?? "http://localhost:4000"}/api/:path*` }];
  },
};

export default config;
