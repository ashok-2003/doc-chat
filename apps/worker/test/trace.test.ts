// Langfuse tracing (spec §14) around a real ingest: every stage has a span with counts and cost, and not one attribute
// value contains a word of the document, its title or its file name (spec §6, §12).
import { createRecordingTracer } from "@doc-chat/ai";
import { withUser } from "@doc-chat/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ingestVersion } from "../src/ingest.js";
import { makeDeps, newUser, readFixture, startEnv, textFile, upload, type Env } from "./helpers.js";

let env: Env;
beforeAll(async () => {
  env = await startEnv();
});
afterAll(async () => {
  await env.stop();
});

const META = "langfuse.observation.metadata.";
const values = (spans: { attributes: Record<string, unknown> }[]) =>
  spans.flatMap((s) => Object.entries(s.attributes).map(([k, v]) => ({ k, v: String(v) })));
const words = (text: string) => [...new Set(text.toLowerCase().match(/\p{L}{5,}/gu) ?? [])];

describe("upload trace", () => {
  it("records every stage of a text upload without any of its words", async () => {
    const u = await newUser(env);
    const body = [
      "# Zephyrine indemnification schedule",
      "",
      "The quokka consortium shall remit forty thousand dubloons to the marmalade escrow within fortnight.",
      "",
      "Bartholomew Featherstonehaugh countersigns every addendum.",
    ].join("\n");
    const v = await upload(env, u, { name: "quokka-ledger.md", title: "Quokka ledger", bytes: textFile(body) });
    const tracer = createRecordingTracer({ strict: true });
    const { deps } = makeDeps(env);
    expect(await ingestVersion({ ...deps, tracer }, v)).toBe("done");
    await tracer.flush();

    const spans = tracer.spans();
    expect(spans.map((s) => s.name).sort()).toEqual(["chunk", "embed", "pages", "switch", "upload", "validate"]);
    const by = Object.fromEntries(spans.map((s) => [s.name, s.attributes]));
    expect(by.upload![`${META}outcome`]).toBe("done");
    expect(by.validate![`${META}kind`]).toBe("md");
    expect(by.chunk![`${META}chunks`]).toBeGreaterThan(0);
    expect(by.embed![`${META}embedded`]).toBe(by.chunk![`${META}chunks`]);
    expect(by.embed![`${META}reused`]).toBe(0);
    expect(typeof by.embed![`${META}costUsd`]).toBe("number");

    const banned = words([body, "quokka-ledger.md", "Quokka ledger"].join(" "));
    expect(banned.length).toBeGreaterThan(10);
    for (const { k, v: value } of values(spans)) {
      for (const w of banned) expect(value.toLowerCase(), `${k} leaks "${w}"`).not.toContain(w);
    }
  });

  it("records page routing, AI reads and reuse for a PDF, still without text", async () => {
    const u = await newUser(env);
    const bytes = await readFixture("hard.pdf");
    const v = await upload(env, u, { name: "hard.pdf", bytes });
    const tracer = createRecordingTracer({ strict: true });
    const { deps } = makeDeps(env);
    expect(await ingestVersion({ ...deps, tracer }, v)).toBe("done");

    const spans = tracer.spans();
    const names = spans.map((s) => s.name);
    expect(names).toEqual(
      expect.arrayContaining(["upload", "validate", "pages", "similarity", "chunk", "embed", "switch"]),
    );
    const pages = spans.find((s) => s.name === "pages")!.attributes;
    expect(pages[`${META}pages`]).toBe(5);
    expect(pages[`${META}routedHard`]).toBe(4);
    expect(pages[`${META}aiRead`]).toBe(4);
    expect(typeof pages[`${META}costUsd`]).toBe("number");
    // every stage is a child of the one upload trace
    const root = spans.find((s) => s.name === "upload")!;
    expect(spans.filter((s) => s !== root).every((s) => s.parent !== null)).toBe(true);

    const chunkText = await withUser(env.pool, u, async (tx) => {
      const { rows } = await tx.client.query<{ content: string }>("SELECT content FROM chunk_contents");
      return rows.map((r) => r.content).join(" ");
    });
    const banned = words(`${chunkText} hard.pdf`).filter((w) => w.length >= 6);
    expect(banned.length).toBeGreaterThan(5);
    for (const { k, v: value } of values(spans)) {
      for (const w of banned) expect(value.toLowerCase(), `${k} leaks "${w}"`).not.toContain(w);
    }
  });

  it("runs unchanged without a tracer", async () => {
    const u = await newUser(env);
    const v = await upload(env, u, { name: "plain.txt", bytes: textFile("Plain words about harbour pilots.") });
    const { deps } = makeDeps(env);
    expect(await ingestVersion(deps, v)).toBe("done");
  });
});
