// A run that fits a daily quota: each item's result is appended to evals/results/partial/{config}-{date}.jsonl as soon as
// it is done, `--resume` skips the items already there, and a spent per-day quota stops the run cleanly with exit code 3.
// The final {config}-{date}.json is written only when every item has a result.
import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { QuotaExhaustedError, type GeminiTier } from "@doc-chat/ai";
import { RESULTS_DIR } from "./calibrate.js";
import type { Config, ItemResult } from "./metrics.js";
import type { GoldenItem } from "./schema.js";

// What each item's AI calls cost, kept per item even when items overlap: every metered call charges the item whose
// async context it runs in. A run that is resumed over several days then sums its items' costs, not one session's.
const itemSpend = new AsyncLocalStorage<{ usd: number }>();

/** Adds a metered call's cost to the item running in this async context; outside an item (ingestion) it does nothing. */
export function chargeItem(usd: number): void {
  const store = itemSpend.getStore();
  if (store) store.usd += usd;
}

/** Runs one item and returns its result with `costUsd`: what its own AI calls cost. */
export async function withItemCost(run: () => Promise<ItemResult>): Promise<ItemResult> {
  const store = { usd: 0 };
  const result = await itemSpend.run(store, run);
  return { ...result, costUsd: store.usd };
}

/** The questions' cost of a run: every item's own cost, earlier sessions included (older results without one count 0). */
export const itemsCostUsd = (results: ItemResult[]): number => results.reduce((sum, r) => sum + (r.costUsd ?? 0), 0);

/** Exit code of a run that stopped because the daily quota is used up: unfinished, not failed. */
export const EXIT_QUOTA = 3;

/** Calls to Flash-Lite per item: the answer, the sufficiency judge, and the correctness judge (about). */
export const FLASH_LITE_CALLS_PER_ITEM = 3;
/** Free tier's daily request limit for Flash-Lite, as measured on AI Studio's rate-limit page. */
const FREE_REQUESTS_PER_DAY = 500;

export const PARTIAL_DIR = join(RESULTS_DIR, "partial");
export const partialPath = (config: Config, date: string, dir: string = PARTIAL_DIR): string =>
  join(dir, `${config}-${date}.jsonl`);

/** Adds one result as a line. Creates the folder; a line is one write, so a killed run leaves at most one torn line. */
export function appendResult(path: string, result: ItemResult): void {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(result)}\n`);
}

/** The results in a partial file, in the order written. A line that does not parse (cut off mid-write) is skipped. */
export function readPartial(path: string): ItemResult[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .flatMap((line) => {
      if (!line.trim()) return [];
      try {
        const r = JSON.parse(line) as ItemResult;
        return typeof r?.id === "string" ? [r] : [];
      } catch {
        return [];
      }
    });
}

/** The newest partial file of `config` (by the date in its name), or null. */
export function latestPartial(config: Config, dir: string = PARTIAL_DIR): string | null {
  if (!existsSync(dir)) return null;
  const re = new RegExp(`^${config}-\\d{4}-\\d{2}-\\d{2}\\.jsonl$`);
  const newest = readdirSync(dir)
    .filter((f) => re.test(f))
    .sort()
    .at(-1);
  return newest ? join(dir, newest) : null;
}

/**
 * The items that count as done, by id (the last record of an id wins). An item that ended in an error is not done: a
 * resume runs it again.
 */
export function finishedResults(results: ItemResult[]): Map<string, ItemResult> {
  const last = new Map(results.map((r) => [r.id, r]));
  return new Map([...last].filter(([, r]) => r.status !== "error"));
}

/**
 * Runs the items that are not in `finished`, `concurrency` at a time, calling `record` with each result as it is done.
 * When `run` throws QuotaExhaustedError no further item starts (those already running finish) and the quota error is
 * returned. Any other error is `run`'s to handle. `results` holds every finished item (earlier and new) in item order.
 */
export async function runItems(o: {
  items: GoldenItem[];
  finished: Map<string, ItemResult>;
  concurrency: number;
  run: (item: GoldenItem, index: number) => Promise<ItemResult>;
  record: (result: ItemResult) => void;
}): Promise<{ results: ItemResult[]; quota: QuotaExhaustedError | null }> {
  const done = new Map(o.finished);
  const todo = o.items.flatMap((item, index) => (o.finished.has(item.id) ? [] : [{ item, index }]));
  let quota: QuotaExhaustedError | null = null;
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(Math.max(o.concurrency, 1), todo.length) }, async () => {
      while (!quota && next < todo.length) {
        const { item, index } = todo[next++]!;
        try {
          const r = await o.run(item, index);
          done.set(item.id, r);
          o.record(r);
        } catch (error) {
          if (!(error instanceof QuotaExhaustedError)) throw error;
          quota ??= error;
        }
      }
    }),
  );
  return { results: o.items.flatMap((item) => (done.has(item.id) ? [done.get(item.id)!] : [])), quota };
}

export const quotaStopMessage = (done: number, total: number, retryAt: Date): string =>
  `Daily free quota used after ${done} of ${total} items. Run again after ${retryAt.toLocaleString()} with --resume.`;

/** What a real run says before it starts: the tier, and how many calls to expect. */
export function startMessage(items: number, config: Config, tier: GeminiTier): string {
  const head = `Real run: ${items} items, config "${config}", ${tier} tier.`;
  if (tier !== "free") return head;
  const calls = items * FLASH_LITE_CALLS_PER_ITEM;
  return (
    `${head} Flash-Lite does everything: roughly ${FLASH_LITE_CALLS_PER_ITEM} Flash-Lite calls per item ` +
    `(the answer, the sufficiency judge, the correctness judge), so about ${calls} calls against the ` +
    `${FREE_REQUESTS_PER_DAY} a day of the free tier. Items run one at a time. If the daily quota runs out the run ` +
    "stops and keeps its results; continue it with --resume."
  );
}
