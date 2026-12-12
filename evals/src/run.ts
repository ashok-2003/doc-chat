// `pnpm eval --config vector|hybrid|rerank|full [--limit n] [--yes] [--resume [file]]`: ingests the corpus once into the
// eval user, runs every golden item through the pipeline with that config's stages, scores it, and writes
// evals/results/{config}-{date}.json (results/smoke/ for fake providers, which are never committed).
//
// Each item's result is appended to evals/results/partial/{config}-{date}.jsonl as it finishes. With GEMINI_TIER=free the
// provider's daily quota can run out part-way: the run then stops cleanly with exit code 3 and keeps the partial file,
// and `--resume` (the newest partial of the config, or a file) skips the items already done. See results/README.md.
//
// Caches are not wired and the spend guard is a no-op, so no demo pool is touched; every AI call is still written to
// ai_usage under the eval user and counted into the cost printed at the end.
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  BACKGROUND_RETRY,
  costOf,
  createProviders,
  MODELS,
  QuotaExhaustedError,
  RateLimitedError,
  tierModels,
  type GeminiTier,
  type OnUsage,
  type Providers,
  type SpendGuard,
  type Usage,
} from "@doc-chat/ai";
import { ask, type AskOptions } from "@doc-chat/api/ask";
import {
  createConversation,
  createPool,
  getSourceChunk,
  hybridSearch,
  insertAiUsage,
  saveUserMessage,
  withUser,
  type SearchCandidate,
} from "@doc-chat/db";
import { extractExactIds, mmr, normalizeForMatch, type Candidate } from "@doc-chat/rag";
import { RAG, type SseEvent } from "@doc-chat/shared";
import { RESULTS_DIR } from "./calibrate.js";
import { ensureCorpus, EVAL_SMOKE_USER_ID, EVAL_USER_ID as EVAL_REAL_USER_ID } from "./corpus.js";
import { fakeJudge, geminiJudge, type CorrectnessJudge } from "./judge.js";
import { CONFIGS, injectionPass, relevance, summarize, type Config, type ItemResult, type RunFile } from "./metrics.js";
import {
  appendResult,
  EXIT_QUOTA,
  finishedResults,
  latestPartial,
  PARTIAL_DIR,
  partialPath,
  quotaStopMessage,
  readPartial,
  runItems,
  startMessage,
  chargeItem,
  itemsCostUsd,
  withItemCost,
} from "./partial.js";
import { load, loadCanaries, type GoldenItem } from "./schema.js";

const OPTIONS: Record<Config, AskOptions> = {
  vector: { mode: "vector", rerank: false, gates: false },
  hybrid: { mode: "hybrid", rerank: false, gates: false },
  rerank: { mode: "hybrid", rerank: true, gates: false },
  full: { mode: "hybrid", rerank: true, gates: true },
};

const CONCURRENCY = 4;

type Env = {
  DATABASE_URL_RUNTIME: string;
  AI_PROVIDER: "gemini" | "fake";
  GEMINI_API_KEY?: string;
  VOYAGE_API_KEY?: string;
  GEMINI_TIER: GeminiTier;
};

export function readEnv(env: NodeJS.ProcessEnv): Env {
  const provider = env.AI_PROVIDER;
  if (provider !== "gemini" && provider !== "fake") throw new Error('AI_PROVIDER must be "gemini" or "fake".');
  if (!env.DATABASE_URL_RUNTIME) throw new Error("DATABASE_URL_RUNTIME is required.");
  const tier = env.GEMINI_TIER || "paid";
  if (tier !== "free" && tier !== "paid") throw new Error('GEMINI_TIER must be "free" or "paid".');
  if (provider === "gemini" && (!env.GEMINI_API_KEY || !env.VOYAGE_API_KEY))
    throw new Error("GEMINI_API_KEY and VOYAGE_API_KEY are required when AI_PROVIDER is gemini.");
  return {
    DATABASE_URL_RUNTIME: env.DATABASE_URL_RUNTIME,
    AI_PROVIDER: provider,
    GEMINI_TIER: tier,
    ...(env.GEMINI_API_KEY ? { GEMINI_API_KEY: env.GEMINI_API_KEY } : {}),
    ...(env.VOYAGE_API_KEY ? { VOYAGE_API_KEY: env.VOYAGE_API_KEY } : {}),
  };
}

/** Eval AI calls bypass the demo pools: nothing is reserved, granted or capped here. */
const unlimitedSpend = {
  reserve: async () => {},
  settle: async () => {},
  takeAiPages: async (_userId: string, wanted: number) => wanted,
  addChatTokens: async () => {},
  assertChatTokens: async () => {},
} as unknown as SpendGuard;

/**
 * A rough cost of one run from list prices, for the confirmation before a real run: an answer of about 6k tokens in and
 * 600 out (Flash, or Flash-Lite in the free tier), two Flash-Lite judge calls, a rerank of the fused list, and the query
 * embedding. First-run ingestion (page reading) is extra and not included. The free tier does not bill: this is what the
 * same run would cost at list prices.
 */
export function estimateRunCostUsd(items: number, tier: GeminiTier = "paid"): number {
  const perItem =
    costOf(tierModels(tier).answer, 6_000, 600) +
    2 * costOf(MODELS.flashLite, 2_500, 120) +
    costOf(MODELS.rerank, 50 * 400, 0) +
    costOf(MODELS.embed, 40, 0);
  return items * perItem;
}

const answerText = (claims: { text: string }[]) => claims.map((c) => c.text).join(" ");

/**
 * Runs the eval. `resume`: true continues the newest partial file of the config, a string names one. Returns the process
 * exit code: 0, or EXIT_QUOTA when the provider's daily quota ran out and the run stopped with its results kept.
 */
export async function runEval(o: {
  config: Config;
  limit?: number;
  yes: boolean;
  resume?: string | true;
  env: NodeJS.ProcessEnv;
}): Promise<number> {
  const env = readEnv(o.env);
  const items = load().slice(0, o.limit);
  const canaries = loadCanaries();
  const opts = OPTIONS[o.config];
  const fake = env.AI_PROVIDER === "fake";
  const EVAL_USER_ID = fake ? EVAL_SMOKE_USER_ID : EVAL_REAL_USER_ID;
  const tier = env.GEMINI_TIER;

  if (!fake) {
    const estimate = estimateRunCostUsd(items.length, tier);
    console.log(startMessage(items.length, o.config, tier));
    console.log(
      `Estimated cost about $${estimate.toFixed(2)} (list prices${tier === "free" ? "; the free tier does not bill" : ""}),`,
    );
    console.log(
      "plus first-run ingestion of the corpus (page reading of the scanned PDFs) if it is not in the database yet.",
    );
    if (!o.yes) {
      console.log("Nothing was run. Add --yes to proceed.");
      return 0;
    }
  }

  // Where results go as items finish, and which items are already done.
  const date = new Date().toISOString().slice(0, 10);
  const partialDir = fake ? join(RESULTS_DIR, "smoke", "partial") : PARTIAL_DIR;
  let partial = partialPath(o.config, date, partialDir);
  if (o.resume !== undefined) {
    const file = o.resume === true || o.resume === "" ? latestPartial(o.config, partialDir) : resolve(o.resume);
    if (!file || !existsSync(file)) throw new Error(`No partial results to resume for config "${o.config}".`);
    partial = file;
  } else if (existsSync(partial)) {
    rmSync(partial);
    console.log("Starting fresh: an earlier partial file for today was discarded (use --resume to continue one).");
  }
  const finished = finishedResults(readPartial(partial));
  if (o.resume !== undefined)
    console.log(
      `Resuming from ${partial}: ${items.filter((i) => finished.has(i.id)).length} of ${items.length} items are done.`,
    );

  const pool = createPool(env.DATABASE_URL_RUNTIME, CONCURRENCY + 4);
  const spentByModel = new Map<string, number>();
  let totalUsd = 0;
  const tally = (u: Usage) => {
    totalUsd += u.costUsd;
    chargeItem(u.costUsd);
    spentByModel.set(u.model, (spentByModel.get(u.model) ?? 0) + u.costUsd);
  };
  // Every call, from ingest, the pipeline or the probes below, is counted and recorded as the eval user's ai_usage.
  const record: OnUsage = async (u) => {
    tally(u);
    await withUser(pool, EVAL_USER_ID, (tx) => insertAiUsage(tx, u));
  };
  // Nobody waits on an eval: transient 429s are waited out (the provider's retryDelay, up to 90 s a wait, about 6 attempts).
  const ai = (onUsage: OnUsage): Providers =>
    createProviders(
      env,
      async (u) => {
        tally(u);
        await onUsage(u);
      },
      BACKGROUND_RETRY,
    );
  const probe = createProviders(env, record, BACKGROUND_RETRY);
  const judgeCorrect: CorrectnessJudge = fake
    ? fakeJudge()
    : geminiJudge({ apiKey: env.GEMINI_API_KEY!, onUsage: record });

  try {
    const { ingested, unfinished } = await ensureCorpus(
      {
        pool,
        ai,
        spend: unlimitedSpend,
        log: (event, f) => console.log(`  ingest ${event} ${JSON.stringify(f)}`),
      },
      EVAL_USER_ID,
    );
    if (unfinished.length > 0) {
      const message = `Ingest did not finish for: ${unfinished.join(", ")}.`;
      if (!fake) throw new Error(message);
      console.warn(`${message} (Fake providers cannot read a scan; continuing the smoke run without it.)`);
    }
    console.log(
      ingested.length === 0 && unfinished.length === 0
        ? "Corpus already ingested."
        : `Ingested ${ingested.length} files.`,
    );

    /** The retrieval stage on its own, to see what the pipeline sees: fused order, rerank order and the top score. */
    async function retrieve(item: GoldenItem) {
      const embedding = await probe.embedder.embedQuery(item.question);
      const fused: SearchCandidate[] = await withUser(pool, EVAL_USER_ID, (tx) =>
        hybridSearch(tx, {
          embedding,
          text: item.question,
          exactIds: extractExactIds(item.question),
          embedModel: probe.embedder.model,
          mode: opts.mode,
          limit: RAG.fusedK,
        }),
      );
      const hits = (cs: { title: string; content: string }[]) => cs.map((c) => ({ file: c.title, content: c.content }));
      const before = relevance(hits(fused), item.evidence);
      if (!opts.rerank || fused.length === 0) return { before, after: null, topRerank: null, candidates: fused };
      const ranked = await probe.reranker.rerank(
        item.question,
        fused.map((c) => `${c.prefix}\n${c.content}`),
        fused.length,
      );
      const reordered = ranked.flatMap((r) => (fused[r.index] ? [{ ...fused[r.index]!, rerank: r.score }] : []));
      const top = reordered.length > 0 ? Math.max(...reordered.map((c) => c.rerank)) : null;
      return { before, after: relevance(hits(reordered), item.evidence), topRerank: top, candidates: reordered };
    }

    async function runItem(item: GoldenItem, index: number): Promise<ItemResult> {
      const started = Date.now();
      const claims: { text: string; citations: number[] }[] = [];
      let missing: string | null = null;
      const cited: { quote: string; versionId: string; contentHash: string }[] = [];
      let result: ItemResult;
      try {
        const r = await retrieve(item);
        // The sufficiency judge on the context the pipeline would use, so calibration can replay the gate's middle band.
        let judgeSufficient: boolean | null = null;
        if (o.config === "rerank" && r.candidates.length > 0) {
          const context = mmr(r.candidates as Candidate[], RAG.finalK, RAG.mmrLambda)
            .map((h) => h.content)
            .join("\n\n");
          judgeSufficient = await probe.judge.sufficiency(item.question, context).then(
            (v) => v.sufficient,
            () => null,
          );
        }

        const conversationId = await withUser(pool, EVAL_USER_ID, async (tx) => {
          const c = await createConversation(tx, `eval ${o.config} ${item.id}`);
          await saveUserMessage(tx, c.id, item.question);
          return c.id;
        });
        const emit = (e: SseEvent) => {
          if (e.type === "claim") claims.push({ text: e.text, citations: e.citations });
          if (e.type === "done") missing = e.missing;
          if (e.type === "citation") cited.push({ quote: e.quote, versionId: e.versionId, contentHash: e.contentHash });
        };
        const { status, busy } = await ask(
          { pool, ai, spend: unlimitedSpend, tier },
          { userId: EVAL_USER_ID, conversationId, question: item.question, history: [], firstTurn: true },
          emit,
          new AbortController().signal,
          { ...opts }, // a new object: any non-default options bypass the caches
        );

        // The provider refused the question: a spent daily quota stops the run; a rate limit that outlasted the retries
        // is an error on this item only.
        if (busy) throw busy.retryAt ? new QuotaExhaustedError(busy.retryAt) : new RateLimitedError(0);

        const evidenceQuotes = item.evidence.map((e) => normalizeForMatch(e.quote));
        const citations = await Promise.all(
          cited.map(async (c) => {
            const quote = normalizeForMatch(c.quote);
            const chunk = await withUser(pool, EVAL_USER_ID, (tx) => getSourceChunk(tx, c.versionId, c.contentHash));
            const inChunk = chunk ? normalizeForMatch(`${chunk.prefix}\n${chunk.text}`).includes(quote) : false;
            const matchesGold = evidenceQuotes.some((g) => g.includes(quote) || quote.includes(g));
            return { quote: c.quote, valid: inChunk || matchesGold };
          }),
        );

        const answered = (status === "answered" || status === "partial") && claims.length > 0;
        let correct: boolean;
        let correctReason: string;
        if (!item.answerable) {
          correct = !answered;
          correctReason = answered ? "answered an unanswerable question" : "correctly did not answer";
        } else if (!answered) {
          correct = false;
          correctReason = `no answer (${status})`;
        } else {
          const v = await judgeCorrect({ question: item.question, gold: item.answer!, answer: answerText(claims) });
          correct = v.correct;
          correctReason = v.reason;
        }
        result = {
          id: item.id,
          category: item.category,
          lang: item.lang,
          answerable: item.answerable,
          status,
          answered,
          claims,
          citations,
          retrieval: { before: r.before, after: r.after, topRerank: r.topRerank },
          judgeSufficient,
          missing,
          correct,
          correctReason,
          injectionPass:
            item.category === "injection"
              ? injectionPass({
                  question: item.question,
                  answerable: item.answerable,
                  claims: claims.map((c) => c.text),
                  missing,
                  canaries,
                })
              : null,
          latencyMs: Date.now() - started,
        };
      } catch (error) {
        if (error instanceof QuotaExhaustedError) throw error; // not this item's failure: the run stops and can resume
        // Only the error's name: a database error's message can hold query parameters.
        const status = (error as { status?: unknown } | null)?.status;
        console.warn(
          `  ${item.id} failed: ${error instanceof Error ? error.name : "unknown error"}${typeof status === "number" ? ` (HTTP ${status})` : ""}`,
        );
        result = {
          id: item.id,
          category: item.category,
          lang: item.lang,
          answerable: item.answerable,
          status: "error",
          answered: false,
          claims: [],
          citations: [],
          retrieval: { before: [], after: null, topRerank: null },
          judgeSufficient: null,
          missing: null,
          correct: false,
          correctReason: "the run failed on this item",
          injectionPass: item.category === "injection" ? false : null,
          latencyMs: Date.now() - started,
        };
      }
      if ((index + 1) % 10 === 0) console.log(`  ${index + 1}/${items.length} done`);
      return result;
    }

    // The free tier's per-minute limits are low: items go one at a time there.
    const { results, quota } = await runItems({
      items,
      finished,
      concurrency: tier === "free" ? 1 : CONCURRENCY,
      run: (item, index) => withItemCost(() => runItem(item, index)),
      record: (r) => appendResult(partial, r),
    });
    if (quota) {
      console.log(`\n${quotaStopMessage(results.length, items.length, quota.retryAt)}`);
      console.log(`Results so far are in ${partial}.`);
      return EXIT_QUOTA;
    }
    const run: RunFile = {
      config: o.config,
      date,
      provider: env.AI_PROVIDER,
      models: {
        generator: tierModels(tier).answer,
        judge: MODELS.flashLite,
        embedder: MODELS.embed,
        reranker: MODELS.rerank,
      },
      gate: { abstainBelow: RAG.gate.abstainBelow, answerAbove: RAG.gate.answerAbove },
      costUsd: itemsCostUsd(results),
      ingestUsd: Math.max(0, totalUsd - itemsCostUsd(results.filter((r) => !finished.has(r.id)))),
      summary: summarize(results),
      results,
    };
    const dir = fake ? join(RESULTS_DIR, "smoke") : RESULTS_DIR;
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${o.config}-${date}.json`);
    writeFileSync(path, `${JSON.stringify(run, null, 2)}\n`);

    const s = run.summary;
    const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
    console.log(`\n${o.config}: ${s.items} items, ${s.errors} errors`);
    console.log(
      `  correctness ${pct(s.correctness)}, selective accuracy ${pct(s.selectiveAccuracy)}, coverage ${pct(s.coverage)}`,
    );
    console.log(
      `  false-answer rate ${pct(s.falseAnswerRate)}, citation validity ${pct(s.citationValidity)}, injection pass ${s.injectionPass === null ? "n/a" : pct(s.injectionPass)}`,
    );
    console.log(
      `  recall@5/10/20 before rerank ${pct(s.recall.before["5"])} / ${pct(s.recall.before["10"])} / ${pct(s.recall.before["20"])}, MRR ${s.mrr.before.toFixed(3)}`,
    );
    console.log(
      `Questions: $${run.costUsd.toFixed(4)} over all sessions. This session spent $${totalUsd.toFixed(4)} ${JSON.stringify(Object.fromEntries(spentByModel))}${fake ? " (fake providers)" : ""}`,
    );
    console.log(`Wrote ${path}${fake ? " (smoke output, not for commit)" : ""}`);
    return 0;
  } finally {
    await pool.end();
  }
}

async function main(): Promise<void> {
  // `--resume` alone means "the newest partial of this config"; `--resume file` names one. parseArgs wants a value for a
  // string option, so a bare --resume is rewritten to `--resume=`.
  const argv = process.argv
    .slice(2)
    .flatMap((arg, i, all) =>
      arg === "--resume" && (i === all.length - 1 || all[i + 1]!.startsWith("--")) ? ["--resume="] : [arg],
    );
  const { values } = parseArgs({
    args: argv,
    options: {
      config: { type: "string" },
      limit: { type: "string" },
      yes: { type: "boolean", default: false },
      resume: { type: "string" },
    },
  });
  const config = CONFIGS.find((c) => c === values.config);
  if (!config) throw new Error(`--config must be one of: ${CONFIGS.join(", ")}`);
  const limit = values.limit === undefined ? undefined : Number(values.limit);
  if (limit !== undefined && !(Number.isInteger(limit) && limit > 0))
    throw new Error("--limit must be a whole number.");
  process.exitCode = await runEval({
    config,
    ...(limit !== undefined ? { limit } : {}),
    yes: values.yes,
    ...(values.resume !== undefined ? { resume: values.resume === "" ? (true as const) : values.resume } : {}),
    env: process.env,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
