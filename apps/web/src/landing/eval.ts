// The landing's eval slot. Two gates, both at build time (vite.config.ts):
//  1. EVAL_FINAL below: false until the final eval is committed. While false, every build shows "eval pending",
//     whatever results sit in a working copy (a mid-run summary must never reach the page).
//  2. When true, vite.config.ts reads eval/results/summary.json only if git tracks it and it is unmodified, so a
//     local build and the Pages build show the same thing.
// Then a score shows only when a tier has finished BOTH the walked run (F) and the one-shot text2cypher baseline (T1)
// on every headline question. Off-schema counts are always shown with their own denominator (queries produced), next
// to how many questions produced a query at all.

/** Flip in the commit that lands the final eval (v2 + strong tier). */
export const EVAL_FINAL: boolean = false;

export interface EvalSide {
  /** Correct / scored, 0..1. */
  accuracy: number;
  correct: number;
  scored: number;
  /** Questions with a result line. */
  n: number;
  /** Questions where the method produced a query ("answered"). */
  produced: number;
  /** Produced queries with any grounding violation (label, type, direction, key, value, syntax). */
  offSchema: number;
}

export interface EvalHeadline {
  tier: string;
  walked: EvalSide;
  oneShot: EvalSide;
  /** The agentic baseline (get_schema + read_cypher), when it too is complete. */
  agentic: EvalSide | null;
}

interface RunMetrics {
  setSize?: number;
  n?: number;
  missing?: number;
  scored?: number;
  correct?: number;
  accuracy?: number | null;
  produced?: number;
  hallucinated?: number;
}

const int = (x: unknown): x is number => typeof x === 'number' && Number.isInteger(x) && x >= 0;

function side(m: RunMetrics | undefined): EvalSide | null {
  if (!m || m.missing !== 0) return null;
  if (typeof m.accuracy !== 'number' || !Number.isFinite(m.accuracy)) return null;
  if (!int(m.scored) || m.scored === 0 || !int(m.correct) || !int(m.n) || !int(m.produced) || !int(m.hallucinated)) return null;
  return { accuracy: m.accuracy, correct: m.correct, scored: m.scored, n: m.n, produced: m.produced, offSchema: m.hallucinated };
}

export function evalHeadline(summary: unknown): EvalHeadline | null {
  const results = (summary as { results?: Record<string, { split?: string; headline?: RunMetrics }> } | null)?.results;
  if (!results || typeof results !== 'object') return null;
  for (const tier of ['small', 'strong']) {
    const run = (m: string) => {
      const r = results[`${tier}-${m}`];
      return r && (r.split === undefined || r.split === 'test') ? side(r.headline) : null;
    };
    const walked = run('F');
    const oneShot = run('T1');
    if (!walked || !oneShot || walked.scored !== oneShot.scored) continue;
    const agentic = run('T2');
    return { tier, walked, oneShot, agentic: agentic && agentic.scored === walked.scored ? agentic : null };
  }
  return null;
}

export const pct = (x: number): string => `${Math.round(x * 100)}%`;

/** "walked 19% correct · answered 60 of 95 · off-schema 0 of 60" */
export const describeSide = (name: string, s: EvalSide): string =>
  `${name} ${pct(s.accuracy)} correct · answered ${s.produced} of ${s.n} · off-schema ${s.offSchema} of ${s.produced}`;
