import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/**
 * Clears the rate-limit counters (`rl:*`) in the compose Redis before a run. The local stack has a single client IP
 * (the web container), so every run adds to the same new-user count and the 21st visitor in an hour would be refused.
 */
export default function globalSetup(): void {
  execFileSync(
    "docker",
    ["compose", "exec", "-T", "redis", "sh", "-c", "redis-cli --scan --pattern 'rl:*' | xargs -r redis-cli del"],
    { cwd: fileURLToPath(new URL("..", import.meta.url)), stdio: "inherit" },
  );
}
