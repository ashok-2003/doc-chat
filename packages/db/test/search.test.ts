// Hybrid search against a real Postgres: vector + keyword + exact IDs, fused in one statement, under row-level security.
import { performance } from "node:perf_hooks";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createPool, withUser } from "../src/index.js";
import {
  chunksByKeys,
  hybridSearch,
  neighborChunks,
  partlySearchable,
  type SearchCandidate,
} from "../src/repo/search.js";
import { createTestUser } from "../src/testing.js";
import { axis, blend, EMBED_MODEL, seedBulk, seedDocument, vocabWord } from "./seed.js";

let pool: pg.Pool;
let user: string;
let other: string;
let contract: Awaited<ReturnType<typeof seedDocument>>;
let invoices: Awaited<ReturnType<typeof seedDocument>>;

const NEUTRAL = axis(1000);
// Vectors for the targets: only moderately close to NEUTRAL (cosine 0.32), behind the 30 closer fillers but inside the
// vector list, so a chunk the keyword (or exact-ID) list puts at rank 1 always scores above any vector-only chunk.
const near = (i: number): number[] => blend({ 1000: 1, [i]: 3 });
const clause = "14.2 Either party may terminate this agreement with thirty days written notice.";
const stems = "Termination fees are payable when the customer cancels early.";
const hindi = "समाप्ति शुल्क अनुबंध के अनुसार देय है।";
const invoice = "Payment for INV-2024-0042 was received on the first of March.";

const search = (
  text: string,
  o: {
    embedding?: number[];
    exactIds?: string[];
    documentIds?: string[];
    mode?: "vector" | "hybrid";
    limit?: number;
    as?: string;
  } = {},
): Promise<SearchCandidate[]> =>
  withUser(pool, o.as ?? user, (tx) =>
    hybridSearch(tx, {
      embedding: o.embedding ?? NEUTRAL,
      text,
      exactIds: o.exactIds ?? [],
      embedModel: EMBED_MODEL,
      documentIds: o.documentIds,
      mode: o.mode ?? "hybrid",
      limit: o.limit ?? 10,
    }),
  );
const contents = (rows: SearchCandidate[]): string[] => rows.map((r) => r.content);

beforeAll(async () => {
  pool = createPool(inject("runtimeUrl"));
  const migrator = createPool(inject("migratorUrl"));
  user = await createTestUser(migrator);
  other = await createTestUser(migrator);
  await migrator.end();
  await withUser(pool, user, async (tx) => {
    contract = await seedDocument(tx, {
      title: "Contract",
      chunks: [
        { content: clause, embedding: near(1) },
        { content: stems, embedding: near(2) },
        { content: hindi, lang: "hi", embedding: near(3) },
        { content: "Governing law is the law of India.", embedding: near(0) },
        { content: "Both: nearest to the query and mentions quasar widgets.", embedding: blend({ 10: 1, 11: 0.1 }) },
        { content: "Only the keyword quasar appears here.", embedding: axis(12) },
        { content: "Only nearest to the query, nothing else.", embedding: blend({ 10: 1, 11: 0.2 }) },
      ],
    });
    invoices = await seedDocument(tx, {
      title: "Invoices",
      chunks: [
        { content: invoice, embedding: near(4) },
        { content: "Unrelated filler about office plants.", embedding: near(5) },
      ],
    });
    // Literal-match fixtures for the exact-ID escaping tests.
    await seedDocument(tx, {
      title: "Codes",
      chunks: [
        { content: "A discount of 50% applies.", embedding: near(20) },
        { content: "A discount of 505 applies.", embedding: near(21) },
        { content: "Voucher A_1 is valid.", embedding: near(22) },
        { content: "Voucher AX1 is valid.", embedding: near(23) },
      ],
    });
    // 30 chunks closer to NEUTRAL than any target (cosine 0.7); the targets follow them, still inside the top-50 vector list.
    await seedDocument(tx, {
      title: "Plants",
      chunks: Array.from({ length: 30 }, (_, i) => ({
        content: `Office plant number ${i} needs water on Tuesdays.`,
        embedding: blend({ 1000: 1, [100 + i]: 1 }),
      })),
    });
    // A superseded version of the contract and an in-progress document: neither may ever be returned.
    await seedDocument(tx, {
      title: "Contract",
      documentId: contract.documentId,
      versionNo: 2,
      status: "superseded",
      active: false,
      chunks: [{ content: "Superseded clause about quasar widgets and termination.", embedding: axis(0) }],
    });
    await seedDocument(tx, {
      title: "Draft",
      status: "indexing",
      active: false,
      chunks: [{ content: "In progress quasar widgets termination INV-2024-0042.", embedding: axis(0) }],
    });
  });
  // Another user's chunks with identical text and identical vectors.
  await withUser(pool, other, async (tx) => {
    await seedDocument(tx, {
      title: "Contract",
      chunks: [
        { content: clause, embedding: axis(1) },
        { content: invoice, embedding: axis(0) },
        { content: hindi, lang: "hi", embedding: axis(0) },
      ],
    });
  });
});

afterAll(async () => {
  await pool.end();
});

describe("hybridSearch", () => {
  it("vector mode returns nearest by cosine", async () => {
    const rows = await search("ignored words", { embedding: axis(2), mode: "vector", limit: 3 });
    expect(rows[0]?.content).toBe(stems);
    const rank = (c: string) => contents(rows).indexOf(c);
    expect(rank(stems)).toBe(0);
    expect(rows.length).toBe(3);
  });

  it("keyword finds exact clause numbers", async () => {
    // limit 1 with a neutral vector: only the keyword list can put the clause first.
    const rows = await search("termination under clause 14.2", { limit: 1 });
    expect(contents(rows)).toEqual([clause]);
  });

  it("keyword finds English stems", async () => {
    // "customers cancelling" shares no surface form with the chunk, only the stems custom / cancel.
    const rows = await search("customers cancelling", { limit: 1 });
    expect(contents(rows)).toEqual([stems]);
  });

  it("finds Hindi chunks by their exact word forms, ignoring Hindi stop words", async () => {
    const rows = await search("समाप्ति शुल्क क्या है", { limit: 1 });
    expect(contents(rows)).toEqual([hindi]);
    const vectorOnly = await search("समाप्ति शुल्क क्या है", { mode: "vector", limit: 1 });
    expect(contents(vectorOnly)).not.toContain(hindi);
  });

  it("builds the keyword query without stop words, so a question made of them finds nothing", async () => {
    const stopOnly = await search("what is the क्या है का", { limit: 200 });
    const vec = await search("x", { mode: "vector", limit: 200 });
    const rrf = (rows: SearchCandidate[]) => rows.map((r) => [r.content, r.rrf]);
    expect(rrf(stopOnly)).toEqual(rrf(vec));
  });

  it("finds exact IDs the tokenizer splits", async () => {
    const rows = await search("status of INV-2024-0042", { exactIds: ["INV-2024-0042"], limit: 1 });
    expect(contents(rows)).toEqual([invoice]);
    const none = await search("status of the invoice", { exactIds: ["INV-2024-0042"], mode: "vector", limit: 1 });
    expect(contents(none)).not.toContain(invoice);
  });

  /** content -> rrf for every returned chunk. */
  const rrfByContent = (rows: SearchCandidate[]): Map<string, number> => new Map(rows.map((r) => [r.content, r.rrf]));

  it("matches IDs case-insensitively", async () => {
    expect(contents(await search("zzzz", { exactIds: ["inv-2024-0042"], limit: 1 }))).toEqual([invoice]);
  });

  it("matches % and _ in an ID only literally", async () => {
    const base = rrfByContent(await search("zzzz", { limit: 200 }));
    for (const [id, hit, miss] of [
      ["50%", "A discount of 50% applies.", "A discount of 505 applies."],
      ["A_1", "Voucher A_1 is valid.", "Voucher AX1 is valid."],
    ] as const) {
      const got = rrfByContent(await search("zzzz", { exactIds: [id], limit: 200 }));
      expect(got.get(hit)).toBeGreaterThan(base.get(hit) ?? 0);
      expect(got.get(miss)).toBe(base.get(miss));
      expect(contents(await search("zzzz", { exactIds: [id], limit: 1 }))).toEqual([hit]);
    }
  });

  it("an ID made only of wildcards or a backslash adds nothing from the exact-ID list", async () => {
    const base = rrfByContent(await search("zzzz", { limit: 200 }));
    for (const id of ["%%", "__", "\\", "\\%", "5%_", "%x%"]) {
      expect(rrfByContent(await search("zzzz", { exactIds: [id], limit: 200 }))).toEqual(base);
    }
  });

  it("ignores empty and whitespace-only IDs instead of matching everything", async () => {
    const base = rrfByContent(await search("zzzz", { limit: 200 }));
    for (const ids of [[""], ["   "], ["\t\n"], ["", " ", "\0"]]) {
      expect(rrfByContent(await search("zzzz", { exactIds: ids, limit: 200 }))).toEqual(base);
    }
    // Duplicates and padding do not change the result of a real ID.
    const once = await search("zzzz", { exactIds: ["INV-2024-0042"], limit: 200 });
    const twice = await search("zzzz", { exactIds: ["INV-2024-0042", " INV-2024-0042 ", ""], limit: 200 });
    expect(rrfByContent(twice)).toEqual(rrfByContent(once));
  });

  it("rank 1 in two lists beats rank 1 in one", async () => {
    const rows = await search("quasar widgets", { embedding: axis(10), limit: 5 });
    // The keyword-only chunk has one query term, the other has both: its keyword rank is clearly lower.
    expect(rows[0]?.content).toBe("Both: nearest to the query and mentions quasar widgets.");
    const kwOnly = rows.find((r) => r.content.startsWith("Only the keyword"));
    const vecOnly = rows.find((r) => r.content.startsWith("Only nearest"));
    expect(rows[0]?.rrf).toBeGreaterThan(Math.max(kwOnly?.rrf ?? 0, vecOnly?.rrf ?? 0));
    // Rank 1 in both of two lists: 2/(60+1).
    expect(rows[0]?.rrf).toBeCloseTo(2 / 61, 6);
  });

  it("never returns superseded or in-progress versions", async () => {
    const rows = await search("quasar widgets termination INV-2024-0042", {
      embedding: axis(0),
      exactIds: ["INV-2024-0042"],
      limit: 50,
    });
    expect(rows.length).toBeGreaterThan(0);
    expect(contents(rows).filter((c) => c.startsWith("Superseded") || c.startsWith("In progress"))).toEqual([]);
    const vec = await search("x", { embedding: axis(0), mode: "vector", limit: 50 });
    expect(contents(vec).filter((c) => c.startsWith("Superseded") || c.startsWith("In progress"))).toEqual([]);
  });

  it("respects the document filter", async () => {
    const rows = await search("termination clause 14.2 INV-2024-0042", {
      exactIds: ["INV-2024-0042"],
      documentIds: [invoices.documentId],
      limit: 50,
    });
    expect(rows.length).toBe(2);
    expect(new Set(rows.map((r) => r.documentId))).toEqual(new Set([invoices.documentId]));
  });

  it("never returns another user's chunks with identical text", async () => {
    const mine = await search("termination clause 14.2 INV-2024-0042 समाप्ति शुल्क", {
      embedding: axis(1),
      exactIds: ["INV-2024-0042"],
      limit: 50,
    });
    const theirs = await search("termination clause 14.2 INV-2024-0042 समाप्ति शुल्क", {
      embedding: axis(1),
      exactIds: ["INV-2024-0042"],
      limit: 50,
      as: other,
    });
    const docsOf = (rows: SearchCandidate[]) => new Set(rows.map((r) => r.documentId));
    expect(docsOf(mine).has(contract.documentId)).toBe(true);
    expect([...docsOf(theirs)].some((d) => d === contract.documentId || d === invoices.documentId)).toBe(false);
    expect(theirs.length).toBe(3);
    expect(mine.length).toBeGreaterThan(0);
  });

  it("survives hostile query text", async () => {
    for (const t of [
      "'",
      "a & b | !c",
      "foo:* (bar)",
      "<-> <2>",
      "😀",
      "the of and",
      "",
      "समाप्ति & 'शुल्क'",
      "a\0b",
      "\\",
    ]) {
      await expect(search(t)).resolves.toBeInstanceOf(Array);
      await expect(search(t, { exactIds: [t] })).resolves.toBeInstanceOf(Array);
    }
  });

  it("returns whole candidates: parsed embedding, metadata, rerank null", async () => {
    const [row] = await search("clause 14.2", { embedding: near(1), limit: 1 });
    expect(row).toMatchObject({
      documentId: contract.documentId,
      title: "Contract",
      versionId: contract.versionId,
      ordinal: 0,
      contentHash: contract.hashes[0],
      pageStart: 1,
      pageEnd: 1,
      headingPath: ["Doc"],
      kind: "text",
      lang: "en",
      flagged: false,
      content: clause,
      prefix: "Contract",
      rerank: null,
    });
    expect(row?.embedding).toHaveLength(1536);
    expect(row?.embedding[1]).toBeCloseTo(3 / Math.sqrt(10), 2);
    expect(row?.rrf).toBeGreaterThan(0);
  });
});

describe("neighborChunks, chunksByKeys, partlySearchable", () => {
  it("returns chunks within the radius, deduplicated, only from the active version", async () => {
    const rows = await withUser(pool, user, (tx) =>
      neighborChunks(
        tx,
        [
          { versionId: contract.versionId, ordinal: 1 },
          { versionId: contract.versionId, ordinal: 2 },
        ],
        1,
        EMBED_MODEL,
      ),
    );
    expect(rows.map((r) => r.ordinal)).toEqual([0, 1, 2, 3]);
    expect(rows.every((r) => r.rrf === 0 && r.rerank === null)).toBe(true);
    expect(rows[0]?.embedding).toHaveLength(1536);
  });

  it("returns nothing for a version that is no longer active", async () => {
    const rows = await withUser(pool, user, async (tx) => {
      const old = await seedDocument(tx, { title: "Old", chunks: [{ content: "a" }, { content: "b" }] });
      await tx.client.query("UPDATE documents SET active_version_id = NULL WHERE id = $1", [old.documentId]);
      return neighborChunks(tx, [{ versionId: old.versionId, ordinal: 0 }], 1, EMBED_MODEL);
    });
    expect(rows).toEqual([]);
  });

  it("looks chunks up by version, content hash and ordinal, active versions only", async () => {
    const rows = await withUser(pool, user, (tx) =>
      chunksByKeys(
        tx,
        [
          { versionId: contract.versionId, contentHash: contract.hashes[1]!, ordinal: 1 },
          { versionId: contract.versionId, contentHash: "wrong-hash", ordinal: 2 },
          { versionId: invoices.versionId, contentHash: invoices.hashes[0]!, ordinal: 0 },
        ],
        EMBED_MODEL,
      ),
    );
    expect(rows.map((r) => r.content).sort()).toEqual([stems, invoice].sort());
    expect(rows.every((r) => r.rrf === 0)).toBe(true);
    expect(await withUser(pool, user, (tx) => chunksByKeys(tx, [], EMBED_MODEL))).toEqual([]);
  });

  it("lists active documents whose searchable pages are fewer than their pages", async () => {
    const found = await withUser(pool, user, async (tx) => {
      await seedDocument(tx, {
        title: "Scan",
        chunks: [{ content: "scan" }],
        stats: { partial: { searchablePages: 3, totalPages: 10 } },
      });
      await seedDocument(tx, {
        title: "Complete",
        chunks: [{ content: "c" }],
        stats: { partial: { searchablePages: 5, totalPages: 5 } },
      });
      await seedDocument(tx, {
        title: "Inactive scan",
        chunks: [{ content: "x" }],
        active: false,
        stats: { partial: { searchablePages: 1, totalPages: 9 } },
      });
      return partlySearchable(tx);
    });
    expect(found).toEqual([{ title: "Scan", searchablePages: 3, totalPages: 10 }]);
  });
});

// Timing tests are noisy on shared machines: run them with RUN_PERF=1 (the optional `perf` CI job does).
describe.skipIf(!process.env.RUN_PERF)("performance", () => {
  // Exact scan under row-level security (no index is usable), after one warm-up query; median of 5 runs.
  const measure = async (asUser: string, text: string): Promise<number[]> => {
    const run = (): Promise<SearchCandidate[]> =>
      search(text, { embedding: NEUTRAL, exactIds: ["ref-4711"], as: asUser, limit: 20 });
    await run(); // warm-up
    const times: number[] = [];
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      const rows = await run();
      times.push(performance.now() - t0);
      expect(rows.length).toBe(20);
    }
    if (process.env.PERF_LOG) console.log(`${text.slice(0, 30)}: ${times.map((t) => t.toFixed(1)).join(", ")} ms`);
    return times;
  };
  const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? Infinity;
  const newUser = async (): Promise<string> => {
    const migrator = createPool(inject("migratorUrl"));
    try {
      return await createTestUser(migrator);
    } finally {
      await migrator.end();
    }
  };
  const analyze = async (): Promise<void> => {
    // What autovacuum's auto-analyze does shortly after a bulk load; without it the planner works from defaults.
    const migrator = createPool(inject("migratorUrl"));
    await migrator.query("ANALYZE");
    await migrator.end();
  };

  it("runs under 150 ms for 12,000 chunks", async () => {
    const bulkUser = await newUser();
    await withUser(pool, bulkUser, (tx) => seedBulk(tx, "Bulk", 12_000));
    await withUser(pool, other, (tx) => seedBulk(tx, "Other bulk", 500));
    await analyze();
    expect(median(await measure(bulkUser, `${vocabWord(7)} ${vocabWord(11)} ${vocabWord(13)} 4711`))).toBeLessThan(150);
  }, 120_000);

  it("runs under 150 ms for a realistic question whose stop words occur in most chunks", async () => {
    const common = "what is the of and to in क्या है का की के में से और";
    const bulkUser = await newUser();
    await withUser(pool, bulkUser, (tx) => seedBulk(tx, "Bulk", 12_000, common));
    await analyze();
    const question = `what is the ${vocabWord(7)} ${vocabWord(11)} क्या है का की के में 4711`;
    expect(median(await measure(bulkUser, question))).toBeLessThan(150);
  }, 120_000);
});
