import { randomUUID } from "node:crypto";
import { withUser } from "@doc-chat/db";
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { APP_ORIGIN, buildTestApp } from "./helpers.js";
import { seedDocument } from "./seed.js";

const jobs: Array<{ name: string; data: Record<string, unknown> }> = [];
const { app, pool, close } = buildTestApp(
  {},
  {
    enqueue: async (_tx, name, data) => {
      jobs.push({ name, data });
    },
  },
);
afterAll(close);

async function newUser() {
  const agent = request.agent(app);
  const me = await agent.get("/api/me");
  return { agent, userId: me.body.userId as string };
}
type Agent = Awaited<ReturnType<typeof newUser>>["agent"];
const decide = (agent: Agent, id: string, body: unknown) =>
  agent
    .post(`/api/versions/${id}/decision`)
    .set("Origin", APP_ORIGIN)
    .send(body as object);

/** A live document and a version of its own that waits for a decision about it. */
async function waiting(userId: string) {
  const old = await seedDocument(pool, userId, { title: "Contract", chunks: [{ content: "Clause one." }] });
  const held = await seedDocument(pool, userId, {
    title: "Contract edited",
    chunks: [],
    active: false,
    status: "needs_decision",
  });
  await withUser(pool, userId, ({ client }) =>
    client.query("UPDATE document_versions SET stats = $2::jsonb WHERE id = $1", [
      held.versionId,
      JSON.stringify({ similarTo: { documentId: old.documentId, title: "Contract", match: 0.9 } }),
    ]),
  );
  return { old, held };
}
const jobsFor = (versionId: string) => jobs.filter((j) => j.name === "ingest" && j.data.versionId === versionId);

describe("POST /api/versions/:id/decision", () => {
  it("replace moves the version into the document and queues one ingest; the second click is refused", async () => {
    const { agent, userId } = await newUser();
    const { old, held } = await waiting(userId);
    const r = await decide(agent, held.versionId, { action: "replace" });
    expect(r.status).toBe(204);
    expect(jobsFor(held.versionId)).toEqual([{ name: "ingest", data: { userId, versionId: held.versionId } }]);
    const list = (await agent.get("/api/documents")).body.documents;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: old.documentId, versionCount: 2, latest: { versionNo: 2, status: "queued" } });
    const again = await decide(agent, held.versionId, { action: "replace" });
    expect(again.status).toBe(409);
    expect(jobsFor(held.versionId)).toHaveLength(1);
  });

  it("two clicks at once queue one job", async () => {
    const { agent, userId } = await newUser();
    const { held } = await waiting(userId);
    const both = await Promise.all([
      decide(agent, held.versionId, { action: "separate" }),
      decide(agent, held.versionId, { action: "separate" }),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual([204, 409]);
    expect(jobsFor(held.versionId)).toHaveLength(1);
  });

  it("separate keeps its own document and skips the comparison", async () => {
    const { agent, userId } = await newUser();
    const { held } = await waiting(userId);
    expect((await decide(agent, held.versionId, { action: "separate" })).status).toBe(204);
    expect(jobsFor(held.versionId)).toEqual([
      { name: "ingest", data: { userId, versionId: held.versionId, skipSimilarity: true } },
    ]);
    expect((await agent.get("/api/documents")).body.documents).toHaveLength(2);
  });

  it("replace into a document with a version in progress is 409 version_in_progress and changes nothing", async () => {
    const { agent, userId } = await newUser();
    const { old, held } = await waiting(userId);
    await seedDocument(pool, userId, { title: "x", chunks: [], active: false, status: "queued" }).then((s) =>
      withUser(pool, userId, ({ client }) =>
        client.query("UPDATE document_versions SET document_id = $2, version_no = 2 WHERE id = $1", [
          s.versionId,
          old.documentId,
        ]),
      ),
    );
    const r = await decide(agent, held.versionId, { action: "replace" });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("version_in_progress");
    expect(jobsFor(held.versionId)).toHaveLength(0);
    const status = await withUser(pool, userId, ({ client }) =>
      client.query("SELECT status, document_id FROM document_versions WHERE id = $1", [held.versionId]),
    );
    expect(status.rows[0]).toMatchObject({ status: "needs_decision", document_id: held.documentId });
  });

  it("a version that is not waiting is 409", async () => {
    const { agent, userId } = await newUser();
    const ready = await seedDocument(pool, userId, { title: "Ready", chunks: [{ content: "A." }] });
    const r = await decide(agent, ready.versionId, { action: "separate" });
    expect(r.status).toBe(409);
    expect(jobsFor(ready.versionId)).toHaveLength(0);
  });

  it("another user's version, a missing one and a bad id are 404", async () => {
    const owner = await newUser();
    const stranger = await newUser();
    const { held } = await waiting(owner.userId);
    expect((await decide(stranger.agent, held.versionId, { action: "separate" })).status).toBe(404);
    expect((await decide(stranger.agent, randomUUID(), { action: "separate" })).status).toBe(404);
    expect((await decide(stranger.agent, "nope", { action: "separate" })).status).toBe(404);
    expect(jobsFor(held.versionId)).toHaveLength(0);
    const still = await withUser(pool, owner.userId, ({ client }) =>
      client.query("SELECT status FROM document_versions WHERE id = $1", [held.versionId]),
    );
    expect(still.rows[0].status).toBe("needs_decision");
  });

  it("a body that is not valid is 400, and a request from another origin is refused", async () => {
    const { agent, userId } = await newUser();
    const { held } = await waiting(userId);
    expect((await decide(agent, held.versionId, { action: "merge" })).status).toBe(400);
    expect((await decide(agent, held.versionId, {})).status).toBe(400);
    expect(
      (
        await agent
          .post(`/api/versions/${held.versionId}/decision`)
          .set("Origin", "https://evil.example")
          .send({ action: "replace" })
      ).status,
    ).toBe(403);
  });
});

describe("GET /api/documents/:id/versions", () => {
  it("lists versions newest first, and 404s a foreign or malformed document", async () => {
    const { agent, userId } = await newUser();
    const { old, held } = await waiting(userId);
    await decide(agent, held.versionId, { action: "replace" });
    const r = await agent.get(`/api/documents/${old.documentId}/versions`);
    expect(r.status).toBe(200);
    expect(r.body.map((v: { versionNo: number }) => v.versionNo)).toEqual([2, 1]);
    expect(r.body[0]).toMatchObject({ id: held.versionId, status: "queued" });
    const stranger = await newUser();
    expect((await stranger.agent.get(`/api/documents/${old.documentId}/versions`)).status).toBe(404);
    expect((await agent.get("/api/documents/nope/versions")).status).toBe(404);
  });
});
