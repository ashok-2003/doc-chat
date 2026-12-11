import { createPool, withUser } from "@doc-chat/db";
import { createTestUser } from "@doc-chat/db/testing";
import { afterAll, expect, it } from "vitest";
import { inject } from "vitest";
import { startQueue } from "../src/queue.js";

const pool = createPool(inject("runtimeUrl"), 3);
afterAll(() => pool.end());

it("starts as app_runtime without DDL and sends a job on the caller's transaction", async () => {
  const queue = await startQueue(inject("runtimeUrl"));
  try {
    const userId = await createTestUser(pool);
    await withUser(pool, userId, (tx) => queue.enqueue(tx, "ingest", { documentVersionId: "v1" }));
    const { rows } = await pool.query(
      "select data from pgboss.job where name = 'ingest' and data->>'documentVersionId' = 'v1'",
    );
    expect(rows).toHaveLength(1);
  } finally {
    await queue.stop();
  }
});
