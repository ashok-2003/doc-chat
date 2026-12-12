// Serves the website's static export (apps/web, built with NEXT_OUTPUT=export) from the API, so one origin and one
// process carry the page and the API. Mounted after every /api route (see app.ts).
//
// The page's security headers are the ones next.config.ts sets when Next serves the site; here they are built at runtime
// from S3_ENDPOINT, so the build does not bake in an object store. No compression: it would buffer nothing here, but the
// files are small and the CPU is not.
import { securityHeaders } from "@doc-chat/shared";
import express from "express";

const YEAR = 60 * 60 * 24 * 365;

export function staticSite(dir: string, opts: { objectStore: string | undefined }): express.Router {
  const router = express.Router();
  const headers = securityHeaders({ objectStore: opts.objectStore, dev: false })[0]!.headers;
  router.use(
    express.static(dir, {
      // Index files are not cached beyond a revalidation, so a new deploy is seen at once; hashed assets never change.
      index: "index.html",
      dotfiles: "ignore",
      setHeaders(res, path) {
        for (const { key, value } of headers) res.setHeader(key, value);
        res.setHeader(
          "Cache-Control",
          path.includes("/_next/static/") ? `public, max-age=${YEAR}, immutable` : "no-cache",
        );
      },
    }),
  );
  return router;
}
