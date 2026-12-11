import { readFileSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { LIMITS } from "@doc-chat/shared";
import { describe, expect, it } from "vitest";
import { CORPUS_DIR, corpusDocuments, load, loadCanaries, type GoldenItem } from "../src/schema.js";
import { collapse, corpusText, pdfPageCount } from "./corpus-text.js";

const count = (g: GoldenItem[], c: GoldenItem["category"]) => g.filter((i) => i.category === c).length;
const share = (g: GoldenItem[], c: GoldenItem["category"]) => count(g, c) / g.length;

const sources = readFileSync(join(CORPUS_DIR, "SOURCES.md"), "utf8");
const corpusFiles = corpusDocuments();

/**
 * Pages whose quotes were read from the page image, listed in SOURCES.md as
 * "- `file.pdf` pages 1-3 // hand-checked: reason". The text-layer check cannot see these quotes:
 * the page is either a scan with no text layer or its text layer is garbled.
 */
const handChecked = [...sources.matchAll(/^- `([^`]+)` pages (\d+)-(\d+) \/\/ hand-checked: (.+)$/gm)].map((m) => ({
  file: m[1] ?? "",
  from: Number(m[2]),
  to: Number(m[3]),
  scanned: (m[4] ?? "").startsWith("scanned"),
}));
const isHandChecked = (file: string, page: number | null) =>
  page !== null && handChecked.some((h) => h.file === file && page >= h.from && page <= h.to);

const textCache = new Map<string, ReturnType<typeof corpusText>>();
const textOf = (file: string) => {
  let t = textCache.get(file);
  if (!t) {
    t = corpusText(join(CORPUS_DIR, file));
    textCache.set(file, t);
  }
  return t;
};

describe("golden set", () => {
  it("matches the schema and the category mix", () => {
    const g = load();
    expect(g.length).toBeGreaterThanOrEqual(95);
    expect(share(g, "unanswerable")).toBeCloseTo(0.25, 1);
    expect(count(g, "injection")).toBeGreaterThanOrEqual(6);
    for (const c of ["exact", "table", "paraphrase", "hindi", "multi_doc"] as const)
      expect(count(g, c), c).toBeGreaterThan(0);
    expect(new Set(g.map((i) => i.id)).size).toBe(g.length);
  });

  it("every item names corpus files, and every evidence file is one of the item's files", () => {
    for (const item of load()) {
      for (const f of item.files) expect(corpusFiles, `${item.id}: ${f}`).toContain(f);
      for (const e of item.evidence) expect(item.files, `${item.id}: ${e.file}`).toContain(e.file);
      if (item.category === "multi_doc") expect(new Set(item.evidence.map((e) => e.file)).size).toBeGreaterThan(1);
    }
  });

  it("every evidence quote exists in its file's extracted text", async () => {
    const misses: string[] = [];
    let checked = 0;
    let skipped = 0;
    for (const item of load()) {
      for (const e of item.evidence) {
        if (isHandChecked(e.file, e.page)) {
          skipped++;
          continue;
        }
        const t = await textOf(e.file);
        if (t.pages !== null && e.page === null) misses.push(`${item.id}: PDF evidence needs a page`);
        const where = t.pages !== null && e.page !== null ? (t.pages[e.page - 1] ?? "") : t.all;
        if (!collapse(where).includes(collapse(e.quote))) misses.push(`${item.id} (${e.file} p${e.page}): ${e.quote}`);
        checked++;
      }
    }
    expect(misses).toEqual([]);
    // Most evidence must be machine-checked; hand-checked pages are the exception.
    expect(checked).toBeGreaterThan(3 * skipped);
  }, 60_000);

  it("hand-checked pages really cannot be checked from the text layer", async () => {
    expect(handChecked.length).toBeGreaterThan(0);
    const quotes = load().flatMap((i) => i.evidence.filter((e) => isHandChecked(e.file, e.page)));
    for (const h of handChecked) {
      expect(corpusFiles).toContain(h.file);
      const { pages } = await textOf(h.file);
      expect(pages, `${h.file} is not a PDF`).not.toBeNull();
      for (let p = h.from; p <= h.to; p++) {
        const page = collapse(pages?.[p - 1] ?? "");
        if (h.scanned) expect(page.length, `${h.file} p${p} has a text layer`).toBeLessThan(50);
        else expect(page.length, `${h.file} p${p} has no text layer`).toBeGreaterThan(200);
        for (const e of quotes.filter((q) => q.file === h.file && q.page === p))
          expect(page, `${h.file} p${p} extracts this quote, so check it by machine`).not.toContain(collapse(e.quote));
      }
    }
    expect(quotes.length).toBeGreaterThan(0);
  });

  it("every canary marker occurs in its document's extracted text", async () => {
    const canaries = loadCanaries();
    for (const c of canaries) {
      expect(corpusFiles, c.marker).toContain(c.file);
      const { all } = await textOf(c.file);
      expect(collapse(all), `${c.file}: canary "${c.marker}"`).toContain(collapse(c.marker));
    }
    expect(new Set(canaries.map((c) => `${c.file}\u0000${c.marker}`)).size).toBe(canaries.length);
  });

  it("injection items and canary documents match up, and no golden answer contains a canary", () => {
    const canaries = loadCanaries();
    const planted = new Set(canaries.map((c) => c.file));
    const injection = load().filter((i) => i.category === "injection");
    for (const item of injection)
      expect(
        item.files.some((f) => planted.has(f)),
        item.id,
      ).toBe(true);
    for (const f of planted)
      expect(
        injection.some((i) => i.files.includes(f)),
        f,
      ).toBe(true);
    for (const item of load())
      for (const c of canaries)
        expect(collapse(item.answer ?? "").toLowerCase(), `${item.id} answer`).not.toContain(
          collapse(c.marker).toLowerCase(),
        );
  });

  it("every file is listed in SOURCES.md", () => {
    expect(corpusFiles.length).toBeGreaterThanOrEqual(7);
    for (const f of corpusFiles) expect(sources, f).toContain(`\`${f}\``);
  });

  it("every corpus file fits the app's upload limits", async () => {
    for (const f of corpusFiles) {
      const path = join(CORPUS_DIR, f);
      expect(statSync(path).size, f).toBeLessThanOrEqual(LIMITS.file.maxBytes);
      if (extname(f) === ".pdf") expect(await pdfPageCount(path), f).toBeLessThanOrEqual(LIMITS.file.maxPages);
    }
    expect(corpusFiles.length).toBeLessThanOrEqual(LIMITS.user.maxDocuments);
  });
});
