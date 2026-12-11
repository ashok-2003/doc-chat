import { countTokens } from "../chunk/tokens.js";
import type { Candidate, ContextUnit } from "./types.js";

const key = (c: Candidate): string => `${c.versionId}:${c.ordinal}`;
const sameSection = (a: Candidate, b: Candidate): boolean =>
  a.versionId === b.versionId &&
  a.headingPath.length === b.headingPath.length &&
  a.headingPath.every((h, i) => h === b.headingPath[i]);

/**
 * Small-to-big: grows each hit with neighbours of the same version and heading path, nearest
 * ordinals first, within the per-unit and overall token caps. A chunk is never used twice.
 */
export function buildContextUnits(
  hits: Candidate[],
  neighbors: Candidate[],
  caps: { perUnitTokens: number; totalTokens: number },
): ContextUnit[] {
  const pool = new Map<string, Candidate>();
  for (const c of [...neighbors, ...hits]) pool.set(key(c), c);
  const used = new Set(hits.map(key)); // other hits are never absorbed as neighbours
  const units: ContextUnit[] = [];
  let total = 0;

  for (const hit of hits) {
    const hitTokens = countTokens(hit.content);
    if (units.length > 0 && total + hitTokens > caps.totalTokens) break;
    let unitTokens = hitTokens;
    let overall = total + hitTokens;
    const chunks: Candidate[] = [hit];
    const open = { before: true, after: true };
    for (let d = 1; open.before || open.after; d++) {
      for (const side of ["before", "after"] as const) {
        if (!open[side]) continue;
        const ordinal = side === "before" ? hit.ordinal - d : hit.ordinal + d;
        const cand = pool.get(`${hit.versionId}:${ordinal}`);
        if (!cand || used.has(key(cand)) || !sameSection(hit, cand)) {
          open[side] = false;
          continue;
        }
        const t = countTokens(cand.content);
        if (unitTokens + t > caps.perUnitTokens || overall + t > caps.totalTokens) {
          open[side] = false;
          continue;
        }
        used.add(key(cand));
        unitTokens += t;
        overall += t;
        if (side === "before") chunks.unshift(cand);
        else chunks.push(cand);
      }
    }
    total = overall;
    units.push({ ref: `S${units.length + 1}`, hit, chunks });
  }
  return units;
}
