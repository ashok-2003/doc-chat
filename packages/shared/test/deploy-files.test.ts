import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const read = (f: string) => readFileSync(resolve(root, f), "utf8");

describe("deploy files", () => {
  const dockerfile = read("Dockerfile");
  const stage = (name: string) => {
    const m = new RegExp(`^FROM base AS ${name}\\n([\\s\\S]*?)(?=^FROM )`, "m").exec(dockerfile);
    return m?.[1] ?? "";
  };
  it.each(["api", "worker", "web"])("the %s runtime image defaults to NODE_ENV=production", (name) => {
    expect(stage(name)).toMatch(/^ENV NODE_ENV=production\b/m);
    expect(stage(name)).not.toMatch(/NODE_ENV=development/);
  });
  it("the Render image runs the one-process entry and is the default build", () => {
    expect(dockerfile).toMatch(/^ARG DEPLOY_TARGET=render$/m);
    expect(dockerfile).toMatch(/^FROM worker AS render\n[\s\S]*?^CMD \[.*src\/render\.ts"\]$/m);
    expect(dockerfile).toMatch(/^FROM \$\{DEPLOY_TARGET\} AS deploy$/m);
  });
  it("render.yaml keeps every resource on the free plan in Singapore and every secret out of the file", () => {
    const blueprint = read("render.yaml");
    expect(blueprint.match(/^ {4}plan: free$/gm)).toHaveLength(3);
    expect(blueprint.match(/^ {4}region: singapore$/gm)).toHaveLength(3);
    expect(blueprint).toMatch(/postgresMajorVersion: "18"/);
    expect(blueprint).toMatch(/type: keyvalue[\s\S]*?ipAllowList: \[\]/);
    expect(blueprint).toMatch(/healthCheckPath: \/api\/health/);
    for (const key of ["GEMINI_API_KEY", "VOYAGE_API_KEY", "S3_ENDPOINT", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY"])
      expect(blueprint).toMatch(new RegExp(`- key: ${key}\\n {8}sync: false\\n`));
    for (const key of ["COOKIE_SECRET", "ROLE_PASSWORD_SEED"])
      expect(blueprint).toMatch(new RegExp(`- key: ${key}\\n {8}generateValue: true\\n`));
    expect(blueprint).toMatch(
      /- key: DATABASE_URL\n {8}fromDatabase:\n {10}name: doc-chat-db\n {10}property: connectionString/,
    );
    expect(blueprint).toMatch(/- key: REDIS_URL\n {8}fromService:\n {10}type: keyvalue/);
    // Every literal value is short and boring: nothing that looks like a key, a password or a URL with credentials.
    for (const [, value] of blueprint.matchAll(/^ {8}value: (.*)$/gm)) {
      expect(value).toMatch(/^[\w".-]{1,20}$/);
    }
  });
  it("render.yaml reads the client address from Cloudflare's header, so rate limits key on the visitor", () => {
    expect(read("render.yaml")).toMatch(/- key: CLIENT_IP_HEADER\n {8}value: cf-connecting-ip\n/);
  });
  it("render.yaml sizes the upload-inspection threads for 512 MB", () => {
    const blueprint = read("render.yaml");
    expect(blueprint).toMatch(/- key: INSPECT_HEAP_MB\n {8}value: "128"\n/);
    expect(blueprint).toMatch(/- key: INSPECT_CONCURRENCY\n {8}value: "1"\n/);
  });
  it("compose runs the local stack in development, so the fake AI provider and plain-HTTP cookies work", () => {
    expect(read("docker-compose.yml")).toMatch(/x-app-env: &app-env\n(?: {2}.*\n)*? {2}NODE_ENV: development\n/);
  });
});
