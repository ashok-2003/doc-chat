import type { NextConfig } from "next";

const config: NextConfig = {
  // @doc-chat/shared ships TypeScript source.
  transpilePackages: ["@doc-chat/shared"],
  // The shared package imports "./x.js" for "./x.ts" (NodeNext); webpack needs to be told, Turbopack cannot do it yet.
  webpack(config) {
    config.resolve.extensionAlias = { ".js": [".ts", ".tsx", ".js"] };
    return config;
  },
  async rewrites() {
    return [{ source: "/api/:path*", destination: `${process.env.API_URL ?? "http://localhost:4000"}/api/:path*` }];
  },
};

export default config;
