import type { Pool } from "pg";
import { withUser } from "./with-user.js";

/**
 * Makes sure the user exists, with a corpus row (both left alone if already there), and records the visit:
 * last_seen_at moves at most once an hour, so most requests write nothing.
 */
export async function ensureUser(pool: Pool, id: string): Promise<void> {
  await withUser(pool, id, async ({ client }) => {
    await client.query("INSERT INTO users (id) VALUES ($1) ON CONFLICT DO NOTHING", [id]);
    await client.query("INSERT INTO users_corpus (user_id) VALUES ($1) ON CONFLICT DO NOTHING", [id]);
    await client.query(
      "UPDATE users SET last_seen_at = now() WHERE id = $1 AND last_seen_at < now() - interval '1 hour'",
      [id],
    );
  });
}
