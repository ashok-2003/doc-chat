// Gate calibration (spec §14, §16): searches RAG.gate.abstainBelow and answerAbove over the rerank scores recorded in a
// rerank-config run (gates off), with no new AI calls. For each pair it replays the gate on every item: below
// abstainBelow the question is refused, at or above answerAbove it is answered, in between the recorded sufficiency
// verdict decides. It keeps the pair with the highest coverage whose selective accuracy is at least 95%, and prints it
// with the candidates. It never edits rag-config.ts; a person writes the pair in.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { decideGate } from "@doc-chat/rag";
import type { RunFile } from "./metrics.js";

export const TARGET_SELECTIVE_ACCURACY = 0.95;
export const RESULTS_DIR = fileURLToPath(new URL("../results/", import.meta.url));

/** What calibration needs of one item of a gates-off run. */
export type CalibrationItem = {
  answerable: boolean;
  /** The gates-off run produced a verified answer. */
  answered: boolean;
  /** Answerable and the judge called the answer correct. */
  right: boolean;
  topRerank: number | null;
  /** The sufficiency judge's verdict on the context; null when it failed or was not run. */
  judgeSufficient: boolean | null;
};

export type Candidate = {
  abstainBelow: number;
  answerAbove: number;
  coverage: number;
  selectiveAccuracy: number;
  answered: number;
  falseAnswers: number;
};

/** Replays the gate with these thresholds over the items. */
export function evaluate(items: CalibrationItem[], t: { abstainBelow: number; answerAbove: number }): Candidate {
  const answerables = items.filter((i) => i.answerable).length;
  let answered = 0;
  let right = 0;
  let covered = 0;
  let falseAnswers = 0;
  for (const i of items) {
    const gate = decideGate(i.topRerank, t);
    // The judge only ever refuses; it fails open (no verdict goes on to the answer), as in the pipeline.
    const goes = gate === "answer" || (gate === "judge" && i.judgeSufficient !== false);
    if (!goes || !i.answered) continue; // refused, or the generator itself found nothing verifiable
    answered++;
    if (i.right) right++;
    if (i.answerable) covered++;
    else falseAnswers++;
  }
  return {
    ...t,
    coverage: answerables === 0 ? 0 : covered / answerables,
    selectiveAccuracy: answered === 0 ? 1 : right / answered,
    answered,
    falseAnswers,
  };
}

/** Every pair abstainBelow <= answerAbove on a grid of `step` over 0..1. */
export function grid(items: CalibrationItem[], step = 0.01): Candidate[] {
  const n = Math.round(1 / step);
  const out: Candidate[] = [];
  for (let a = 0; a <= n; a++)
    for (let b = a; b <= n; b++)
      out.push(evaluate(items, { abstainBelow: round(a * step), answerAbove: round(b * step) }));
  return out;
}

const round = (x: number) => Math.round(x * 1000) / 1000;

/**
 * The best pair: highest coverage among those with selective accuracy at or above the target; ties go to higher
 * accuracy, then to the wider judge band (more protection). `met` is false when no pair reaches the target, and the
 * pair returned is then the most accurate one (highest coverage among equals).
 */
export function pick(candidates: Candidate[], target = TARGET_SELECTIVE_ACCURACY): { best: Candidate; met: boolean } {
  const ok = candidates.filter((c) => c.selectiveAccuracy >= target && c.answered > 0);
  const pool = ok.length > 0 ? ok : candidates.filter((c) => c.answered > 0);
  const byCoverage = (a: Candidate, b: Candidate) =>
    ok.length > 0
      ? b.coverage - a.coverage ||
        b.selectiveAccuracy - a.selectiveAccuracy ||
        b.answerAbove - b.abstainBelow - (a.answerAbove - a.abstainBelow)
      : b.selectiveAccuracy - a.selectiveAccuracy ||
        b.coverage - a.coverage ||
        b.answerAbove - b.abstainBelow - (a.answerAbove - a.abstainBelow);
  return { best: [...pool].sort(byCoverage)[0]!, met: ok.length > 0 };
}

export function itemsFromRun(run: RunFile): CalibrationItem[] {
  return run.results.map((r) => ({
    answerable: r.answerable,
    answered: r.answered,
    right: r.answerable && r.correct,
    topRerank: r.retrieval.topRerank,
    judgeSufficient: r.judgeSufficient,
  }));
}

/** The newest `{config}-{date}.json` in `dir`, or null. */
export function latestRun(config: string, dir: string = RESULTS_DIR): RunFile | null {
  const names = readdirSync(dir)
    .filter((f) => new RegExp(`^${config}-\\d{4}-\\d{2}-\\d{2}\\.json$`).test(f))
    .sort();
  const name = names.at(-1);
  return name ? (JSON.parse(readFileSync(join(dir, name), "utf8")) as RunFile) : null;
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

/** The distinct (coverage, accuracy) outcomes, best first, one row each with the widest band that reaches it. */
export function candidateTable(candidates: Candidate[], limit = 15): string {
  const seen = new Map<string, Candidate>();
  for (const c of candidates) {
    const key = `${c.coverage.toFixed(4)}|${c.selectiveAccuracy.toFixed(4)}`;
    const prev = seen.get(key);
    if (!prev || c.answerAbove - c.abstainBelow > prev.answerAbove - prev.abstainBelow) seen.set(key, c);
  }
  const rows = [...seen.values()]
    .filter((c) => c.answered > 0)
    .sort((a, b) => b.coverage - a.coverage || b.selectiveAccuracy - a.selectiveAccuracy)
    .slice(0, limit);
  return [
    "abstainBelow  answerAbove  coverage  selective accuracy  answered  false answers",
    ...rows.map(
      (c) =>
        `${c.abstainBelow.toFixed(2).padStart(12)}  ${c.answerAbove.toFixed(2).padStart(11)}  ${pct(c.coverage).padStart(8)}  ${pct(c.selectiveAccuracy).padStart(18)}  ${String(c.answered).padStart(8)}  ${String(c.falseAnswers).padStart(13)}`,
    ),
  ].join("\n");
}

function main(): void {
  const run = latestRun("rerank");
  if (!run) throw new Error("No rerank-<date>.json in evals/results. Run: pnpm eval --config rerank");
  if (run.provider !== "gemini") throw new Error("That run used fake providers; calibrate on a real one.");
  const items = itemsFromRun(run);
  const withScore = items.filter((i) => i.topRerank !== null).length;
  const candidates = grid(items);
  const { best, met } = pick(candidates);
  console.log(`Calibrating on rerank-${run.date}.json: ${items.length} items, ${withScore} with a rerank score.`);
  console.log(`Gate in that run: ${JSON.stringify(run.gate)} (off in the rerank config).\n`);
  console.log(candidateTable(candidates));
  console.log(
    met
      ? `\nBest pair for >= ${pct(TARGET_SELECTIVE_ACCURACY)} selective accuracy: abstainBelow ${best.abstainBelow}, answerAbove ${best.answerAbove} (coverage ${pct(best.coverage)}, selective accuracy ${pct(best.selectiveAccuracy)}, ${best.falseAnswers} false answers).`
      : `\nNo pair reaches ${pct(TARGET_SELECTIVE_ACCURACY)} selective accuracy. The most accurate one is abstainBelow ${best.abstainBelow}, answerAbove ${best.answerAbove} (coverage ${pct(best.coverage)}, selective accuracy ${pct(best.selectiveAccuracy)}). Say so in the report; do not tune the golden set.`,
  );
  console.log("\nWrite the pair into RAG.gate in packages/shared/src/rag-config.ts, then run: pnpm eval --config full");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
