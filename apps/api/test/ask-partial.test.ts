// A document still waiting for the reading budget answers from the pages read so far, and "Not in your documents"
// says which documents are only partly searchable (spec §8, §10).
import { createFakeProviders, createSpendGuard, type OnUsage, type Providers } from "@doc-chat/ai";
import { createPool, withUser } from "@doc-chat/db";
import { SseEventSchema, type SseEvent } from "@doc-chat/shared";
import { Redis } from "ioredis";
import { afterAll, describe, expect, inject, it } from "vitest";
import { ask } from "../src/chat/ask.js";
import { seedUser } from "./seed.js";

const pool = createPool(inject("runtimeUrl"), 4);
const redis = new Redis(inject("redisUrl"));
const spend = createSpendGuard(redis);
afterAll(async () => {
  await pool.end();
  redis.disconnect();
});

const ai = (onUsage: OnUsage): Providers => createFakeProviders({ onUsage });

async function ask1(seeded: Awaited<ReturnType<typeof seedUser>>, question: string): Promise<SseEvent> {
  const events: SseEvent[] = [];
  await ask(
    { pool, ai, spend },
    { userId: seeded.userId, conversationId: seeded.conversationId, question, history: [] },
    (e) => {
      SseEventSchema.parse(e);
      events.push(e);
    },
    new AbortController().signal,
  );
  return events.at(-1)!;
}

describe("ask with a partly read document", () => {
  it("'Not in your documents' lists partly searchable documents", async () => {
    const seeded = await seedUser(pool);
    await withUser(pool, seeded.userId, (tx) =>
      tx.client.query(
        `UPDATE document_versions SET status = 'waiting_budget',
           stats = '{"partial":{"searchablePages":180,"totalPages":300}}'::jsonb WHERE id = $1`,
        [seeded.msa.versionId],
      ),
    );
    const done = await ask1(seeded, "zebra migration patterns");
    expect(done).toMatchObject({
      type: "done",
      status: "insufficient",
      partlySearchable: [{ title: "Acme MSA", searchablePages: 180, totalPages: 300 }],
    });
  });

  it("lists nothing once the document is fully read", async () => {
    const seeded = await seedUser(pool);
    const done = await ask1(seeded, "zebra migration patterns");
    expect(done).toMatchObject({ status: "insufficient", partlySearchable: [] });
  });
});
