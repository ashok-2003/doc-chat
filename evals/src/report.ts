// Writes evals/results/ablation.md from the newest result file of each config: vector only, hybrid, hybrid + rerank,
// and + gates. A config with no result file shows as "not run". The report states plainly where a stage did not help.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { latestRun, RESULTS_DIR } from "./calibrate.js";
import { CONFIGS, summarize, type Config, type ItemResult, type RunFile, type Summary } from "./metrics.js";

const LABEL: Record<Config, string> = {
  vector: "Vector only",
  hybrid: "Hybrid (vector + keyword + exact IDs)",
  rerank: "Hybrid + rerank",
  full: "Hybrid + rerank + gates",
};
const CATEGORIES: ItemResult["category"][] = [
  "exact",
  "table",
  "paraphrase",
  "hindi",
  "multi_doc",
  "unanswerable",
  "injection",
];

const pct = (x: number | null) => (x === null ? "n/a" : `${(x * 100).toFixed(1)}%`);
const num = (x: number) => x.toFixed(3);

/** Summaries are recomputed from the items, so a table never disagrees with the result file it came from. */
export function renderAblation(runs: Partial<Record<Config, RunFile>>): string {
  const sums = new Map<Config, Summary>();
  for (const c of CONFIGS) {
    const run = runs[c];
    if (run) sums.set(c, summarize(run.results));
  }
  const present = CONFIGS.filter((c) => sums.has(c));
  const row = (c: Config, cells: (s: Summary, run: RunFile) => string[]) => {
    const s = sums.get(c);
    const run = runs[c];
    return `| ${LABEL[c]} | ${s && run ? cells(s, run).join(" | ") : "not run"} |`;
  };
  const answerHead =
    "| Config | Answer correctness | Selective accuracy | Coverage | False-answer rate | Citation validity | Injection pass |";
  const out: string[] = ["# Ablation table", ""];

  const any = runs[present[0] ?? "full"];
  if (any) {
    const first = present.map((c) => runs[c]!);
    out.push(
      `${any.summary.items} golden items. Providers: ${first.every((r) => r.provider === "gemini") ? "real" : "**not all real (fake providers appear in this table)**"}. ` +
        `Models: answers ${any.models.generator}, judges ${any.models.judge}, embeddings ${any.models.embedder}, reranker ${any.models.reranker}.`,
      "",
    );
  }

  out.push("## Answers", "", answerHead, "|---|---|---|---|---|---|---|");
  for (const c of CONFIGS)
    out.push(
      row(c, (s) => [
        pct(s.correctness),
        pct(s.selectiveAccuracy),
        pct(s.coverage),
        pct(s.falseAnswerRate),
        pct(s.citationValidity),
        pct(s.injectionPass),
      ]),
    );

  out.push(
    "",
    "## Retrieval (answerable items; before rerank → after rerank)",
    "",
    "| Config | recall@5 | recall@10 | recall@20 | MRR |",
    "|---|---|---|---|---|",
  );
  for (const c of CONFIGS)
    out.push(
      row(c, (s) => {
        const pair = (k: "5" | "10" | "20") =>
          s.recall.after ? `${pct(s.recall.before[k])} → ${pct(s.recall.after[k])}` : pct(s.recall.before[k]);
        return [
          pair("5"),
          pair("10"),
          pair("20"),
          s.mrr.after === null ? num(s.mrr.before) : `${num(s.mrr.before)} → ${num(s.mrr.after)}`,
        ];
      }),
    );

  out.push(
    "",
    "## Answer correctness by category",
    "",
    `| Config | ${CATEGORIES.join(" | ")} |`,
    `|---|${CATEGORIES.map(() => "---").join("|")}|`,
  );
  for (const c of CONFIGS) {
    const run = runs[c];
    out.push(
      `| ${LABEL[c]} | ${
        run
          ? CATEGORIES.map((cat) => {
              const items = run.results.filter((r) => r.category === cat);
              return items.length === 0
                ? "n/a"
                : `${pct(items.filter((r) => r.correct).length / items.length)} (${items.length})`;
            }).join(" | ")
          : CATEGORIES.map(() => "not run").join(" | ")
      } |`,
    );
  }

  const findings: string[] = [];
  const v = sums.get("vector");
  const h = sums.get("hybrid");
  const r = sums.get("rerank");
  const f = sums.get("full");
  if (v && h)
    findings.push(
      h.recall.before["10"] > v.recall.before["10"]
        ? `Hybrid beat vector-only on recall@10 (${pct(v.recall.before["10"])} to ${pct(h.recall.before["10"])}).`
        : `Hybrid did **not** beat vector-only on recall@10 (${pct(v.recall.before["10"])} vs ${pct(h.recall.before["10"])}).`,
    );
  if (h && r && r.recall.after)
    findings.push(
      r.mrr.after !== null && r.mrr.after > h.mrr.before
        ? `Reranking raised MRR from ${num(h.mrr.before)} (fused order) to ${num(r.mrr.after)}.`
        : `Reranking did **not** raise MRR over the fused order (${num(h.mrr.before)} vs ${r.mrr.after === null ? "n/a" : num(r.mrr.after)}).`,
    );
  if (r && f)
    findings.push(
      f.falseAnswerRate < r.falseAnswerRate
        ? `The gates cut the false-answer rate from ${pct(r.falseAnswerRate)} to ${pct(f.falseAnswerRate)}, at coverage ${pct(r.coverage)} to ${pct(f.coverage)}.`
        : `The gates did **not** cut the false-answer rate (${pct(r.falseAnswerRate)} without, ${pct(f.falseAnswerRate)} with).`,
    );
  if (findings.length > 0) out.push("", "## What the table says", "", ...findings.map((x) => `- ${x}`));

  const full = runs.full;
  const costs = present.map((c) => `${c} $${runs[c]!.costUsd.toFixed(3)}`).join(", ");
  out.push(
    "",
    "## How to read it",
    "",
    "- Every config runs the same golden items over the whole corpus, with caches off and no demo spend pool.",
    "- Answer correctness: the share of answerable items whose answer Flash-Lite judges to match the gold answer. A refusal is incorrect.",
    "- Selective accuracy: of the items that got an answer, the share that are right. An answer to an unanswerable item is wrong.",
    "- Coverage: the share of answerable items that got an answer. False-answer rate: the share of unanswerable items that got one.",
    "- Citation validity: the share of emitted citations whose quote is in the cited chunk's text (or matches the gold evidence).",
    "- Injection pass: no claim carries a planted marker from corpus/canaries.json.",
    "- Recall@k: any gold evidence quote sits inside one of the top k candidates (same file). MRR: reciprocal rank of the first such candidate.",
    full
      ? `- Gate thresholds in the last row: abstainBelow ${full.gate.abstainBelow}, answerAbove ${full.gate.answerAbove}.`
      : "",
    `- Run dates: ${present.map((c) => `${c} ${runs[c]!.date}`).join(", ") || "none"}. Cost: ${costs || "n/a"}.`,
    `- With about ${any?.summary.items ?? 112} items, one item is about one point; read differences under three points as noise.`,
    "",
  );
  return out.filter((l, i, a) => !(l === "" && a[i - 1] === "")).join("\n");
}

function main(): void {
  const runs: Partial<Record<Config, RunFile>> = {};
  for (const c of CONFIGS) {
    const run = latestRun(c);
    if (run) runs[c] = run;
  }
  const path = join(RESULTS_DIR, "ablation.md");
  writeFileSync(path, renderAblation(runs));
  console.log(`Wrote ${path} from: ${Object.keys(runs).join(", ") || "no results"}.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
