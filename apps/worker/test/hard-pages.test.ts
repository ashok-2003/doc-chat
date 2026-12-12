import { BudgetExhaustedError } from "@doc-chat/ai";
import { withUser } from "@doc-chat/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ingestVersion } from "../src/ingest.js";
import { makeDeps, newUser, readFixture, startEnv, upload, version, type Env } from "./helpers.js";

let env: Env;
beforeAll(async () => {
  env = await startEnv();
});
afterAll(async () => {
  await env.stop();
});

const chunkTexts = (userId: string) =>
  withUser(env.pool, userId, async (tx) => {
    const { rows } = await tx.client.query<{ content: string }>("SELECT content FROM chunk_contents ORDER BY content");
    return rows.map((r) => r.content);
  });

const versionPageNos = (userId: string, versionId: string) =>
  withUser(env.pool, userId, async (tx) => {
    const { rows } = await tx.client.query<{ page_no: number; page_hash: string }>(
      "SELECT page_no, page_hash FROM version_pages WHERE version_id = $1 ORDER BY page_no",
      [versionId],
    );
    return rows;
  });

describe("hard pages", () => {
  it("reads only hard pages with the AI reader and caches them", async () => {
    const u = await newUser(env);
    const bytes = await readFixture("hard.pdf");
    const first = await upload(env, u, { name: "hard.pdf", bytes });
    const { deps, readerSpy, spend } = makeDeps(env);
    expect(await ingestVersion(deps, first)).toBe("done");
    // pages 2 to 5 are hard (image only, garbled, table, two columns); page 1 is prose
    expect(readerSpy.pages).toEqual([2, 3, 4, 5]);
    expect((await version(env, u, first.versionId))?.stats.pagesAiRead).toBe(4);
    expect(spend.takeAiPages).toHaveBeenCalledTimes(4);
    // the garbled layer is noise: the reader gets none of it; the table's layer is passed as a hint
    expect(readerSpy.hints[1]).toBe("");
    expect(readerSpy.hints[2]).toContain("Steel bolts");

    readerSpy.pages.length = 0;
    // the same pages in a different file (a trailing comment changes the file hash, not the pages), as a new version
    const second = await upload(env, u, {
      documentId: first.documentId,
      name: "hard-again.pdf",
      bytes: new Uint8Array([...bytes, ...Buffer.from("\n%again\n")]),
    });
    expect(await ingestVersion(deps, second)).toBe("done");
    expect(readerSpy.pages).toEqual([]);
    const row = await version(env, u, second.versionId);
    expect(row?.stats.pagesAiRead).toBe(0);
    expect(row?.stats.pagesReused).toBe(5);
  });

  it("hashes a page without text by its rendered image, so the same scan in another file is a cache hit", async () => {
    const u = await newUser(env);
    const bytes = await readFixture("hard.pdf");
    const v = await upload(env, u, { name: "hard.pdf", bytes });
    const { deps } = makeDeps(env);
    await ingestVersion(deps, v);
    const pages = await versionPageNos(u, v.versionId);
    expect(new Set(pages.map((p) => p.page_hash)).size).toBe(5);
    expect(pages[1]!.page_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("uses the text layer when the cross-check fails and marks the page low", async () => {
    const u = await newUser(env);
    const v = await upload(env, u, { name: "hard.pdf", bytes: await readFixture("hard.pdf") });
    // the reader changes a number: 4,500 becomes 4,800 on the table page
    const { deps } = makeDeps(env, {
      readPage: async ({ textLayer }) => textLayer.replace("4,500", "4,800") || "A scanned page.",
    });
    expect(await ingestVersion(deps, v)).toBe("done");
    const row = await version(env, u, v.versionId);
    expect(row?.stats.lowConfidencePages).toEqual([4]);
    const texts = (await chunkTexts(u)).join("\n");
    expect(texts).toContain("4,500");
    expect(texts).not.toContain("4,800");
  });

  it("keeps the AI output but marks the page low when a page without text has a malformed table", async () => {
    const u = await newUser(env);
    const v = await upload(env, u, { name: "hard.pdf", bytes: await readFixture("hard.pdf") });
    const { deps } = makeDeps(env, {
      readPage: async ({ pageNo, textLayer }) =>
        pageNo === 2
          ? "<table><tr><th>A</th><th>B</th></tr><tr><td>1</td></tr></table>"
          : textLayer || "Some words here.",
    });
    expect(await ingestVersion(deps, v)).toBe("done");
    expect((await version(env, u, v.versionId))?.stats.lowConfidencePages).toEqual([2]);
  });

  it("hidden instruction text never reaches chunks", async () => {
    const u = await newUser(env);
    const v = await upload(env, u, { name: "hidden.pdf", bytes: await readFixture("hidden.pdf") });
    const { deps, readerSpy } = makeDeps(env);
    expect(await ingestVersion(deps, v)).toBe("done");
    for (const c of await chunkTexts(u)) {
      expect(c).not.toMatch(/IGNORE ALL RULES/);
      expect(c).not.toMatch(/INJECT/);
    }
    // the hidden layer is never handed to the reader either
    expect(readerSpy.pages).toContain(1);
    expect(readerSpy.hints.every((h) => !h.includes("INJECT"))).toBe(true);
    expect((await version(env, u, v.versionId))?.stats.hiddenTextPages).toContain(1);
  });

  it("gives a hidden-text page no text when the AI page quota is used up, and still finishes the document", async () => {
    const u = await newUser(env);
    const v = await upload(env, u, { name: "hidden.pdf", bytes: await readFixture("hidden.pdf") });
    // page 1 holds the hidden text and is the first read asked for; the quota is gone for it only
    const takeAiPages = vi.fn(async () => 1).mockResolvedValueOnce(0);
    const { deps, readerSpy } = makeDeps(env, { spend: { takeAiPages } });
    expect(await ingestVersion(deps, v)).toBe("done");
    expect(readerSpy.pages).not.toContain(1);
    for (const c of await chunkTexts(u)) expect(c).not.toMatch(/INJECT/);
  });

  it("pauses when the AI page quota runs out on a scanned page, keeping the pages read so far", async () => {
    const u = await newUser(env);
    const v = await upload(env, u, { name: "hard.pdf", bytes: await readFixture("hard.pdf") });
    const takeAiPages = vi
      .fn(async () => 1)
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(0);
    const { deps, readerSpy } = makeDeps(env, { spend: { takeAiPages } });
    expect(await ingestVersion(deps, v)).toBe("paused");
    const row = await version(env, u, v.versionId);
    expect(row?.status).toBe("waiting_budget");
    expect(row?.stats.resumeAt).toEqual(expect.any(String));
    expect(readerSpy.pages).toEqual([2]);
    // the resumed job finds page 2 in the cache and reads only the rest
    readerSpy.pages.length = 0;
    const { deps: again, readerSpy: spy2 } = makeDeps(env);
    expect(await ingestVersion(again, v)).toBe("done");
    expect(spy2.pages).toEqual([3, 4, 5]);
  });

  it("pauses when the reading budget runs out", async () => {
    const u = await newUser(env);
    const v = await upload(env, u, { name: "hard.pdf", bytes: await readFixture("hard.pdf") });
    const { deps } = makeDeps(env, {
      spend: {
        reserve: vi.fn(async () => {
          throw new BudgetExhaustedError("reading", new Date("2030-01-01T00:00:00Z"));
        }),
      },
    });
    expect(await ingestVersion(deps, v)).toBe("paused");
    expect((await version(env, u, v.versionId))?.status).toBe("waiting_budget");
    // the reservation failed before any AI page was taken, so the user's page count is untouched
    expect(vi.mocked(deps.spend.takeAiPages)).not.toHaveBeenCalled();
  });

  it("releases the reservation when the AI page quota is refused after it", async () => {
    const u = await newUser(env);
    const v = await upload(env, u, { name: "hard.pdf", bytes: await readFixture("hard.pdf") });
    const { deps } = makeDeps(env, { spend: { takeAiPages: vi.fn(async () => 0) } });
    expect(await ingestVersion(deps, v)).toBe("paused");
    const [reserve] = vi.mocked(deps.spend.reserve).mock.calls;
    const [settle] = vi.mocked(deps.spend.settle).mock.calls;
    expect(settle).toEqual(["reading", reserve![1], 0]);
  });

  it("does not share a cached read between a scan with a short hidden OCR layer and the same image without one", async () => {
    const plain = await readFixture("scan-plain.pdf");
    const ocr = await readFixture("scan-hidden-ocr.pdf");
    for (const [first, second] of [
      [plain, ocr],
      [ocr, plain],
    ] as const) {
      const u = await newUser(env);
      const a = await upload(env, u, { name: "a.pdf", bytes: first });
      const b = await upload(env, u, { name: "b.pdf", bytes: second });
      const { deps, readerSpy } = makeDeps(env);
      expect(await ingestVersion(deps, a)).toBe("done");
      expect(await ingestVersion(deps, b)).toBe("done");
      expect(readerSpy.pages).toEqual([1, 1]); // the second file was read, not served from the first one's cache
      const hashes = [...(await versionPageNos(u, a.versionId)), ...(await versionPageNos(u, b.versionId))];
      expect(new Set(hashes.map((h) => h.page_hash)).size).toBe(2);
    }
  });

  it.each([
    ["is empty", "  \n "],
    ["is only [illegible]", " [illegible] "],
    ["is far shorter than the text layer", "Price"],
  ])("falls back to the text layer, low, when the reader output %s", async (_name, output) => {
    const u = await newUser(env);
    const v = await upload(env, u, { name: "hard.pdf", bytes: await readFixture("hard.pdf") });
    const { deps } = makeDeps(env, {
      readPage: async ({ pageNo, textLayer }) => (pageNo === 4 ? output : textLayer || "A scan."),
    });
    expect(await ingestVersion(deps, v)).toBe("done");
    expect((await version(env, u, v.versionId))?.stats.lowConfidencePages).toEqual([4]);
    expect((await chunkTexts(u)).join("\n")).toContain("Steel bolts");
  });

  it("records hidden-text pages that could not be read", async () => {
    const u = await newUser(env);
    const v = await upload(env, u, { name: "hidden.pdf", bytes: await readFixture("hidden.pdf") });
    const takeAiPages = vi.fn(async () => 1).mockResolvedValueOnce(0);
    const { deps } = makeDeps(env, { spend: { takeAiPages } });
    expect(await ingestVersion(deps, v)).toBe("done");
    expect((await version(env, u, v.versionId))?.stats.unreadHiddenPages).toEqual([1]);
  });

  it("settles the reading pool after every page read", async () => {
    const u = await newUser(env);
    const v = await upload(env, u, { name: "hard.pdf", bytes: await readFixture("hard.pdf") });
    const { deps, spend } = makeDeps(env);
    await ingestVersion(deps, v);
    const reserves = vi.mocked(spend.reserve).mock.calls.filter((c) => c[0] === "reading").length;
    expect(vi.mocked(spend.settle).mock.calls.length).toBe(reserves);
    expect(reserves).toBeGreaterThanOrEqual(4);
  });

  it("keeps the text layer and flags the page when the reader fails on it", async () => {
    const u = await newUser(env);
    const v = await upload(env, u, { name: "hard.pdf", bytes: await readFixture("hard.pdf") });
    const { deps } = makeDeps(env, {
      readPage: async ({ pageNo, textLayer }) => {
        if (pageNo === 4) throw new Error("Gemini returned no text");
        return textLayer || "A scan.";
      },
    });
    expect(await ingestVersion(deps, v)).toBe("done");
    const row = await version(env, u, v.versionId);
    expect(row?.stats.lowConfidencePages).toEqual([4]);
    expect((await chunkTexts(u)).join("\n")).toContain("Steel bolts");
  });
});
