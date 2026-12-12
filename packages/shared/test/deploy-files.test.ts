import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const read = (f: string) => readFileSync(resolve(root, f), "utf8");

describe("deploy files (I4)", () => {
  const dockerfile = read("Dockerfile");
  const stage = (name: string) => {
    const m = new RegExp(`^FROM base AS ${name}\\n([\\s\\S]*?)(?=^FROM )`, "m").exec(dockerfile);
    return m?.[1] ?? "";
  };
  it.each(["api", "worker", "web"])("the %s runtime image defaults to NODE_ENV=production", (name) => {
    expect(stage(name)).toMatch(/^ENV NODE_ENV=production\b/m);
    expect(stage(name)).not.toMatch(/NODE_ENV=development/);
  });
  it("compose runs the local stack in development, so the fake AI provider and plain-HTTP cookies work", () => {
    expect(read("docker-compose.yml")).toMatch(/x-app-env: &app-env\n(?: {2}.*\n)*? {2}NODE_ENV: development\n/);
  });
});
