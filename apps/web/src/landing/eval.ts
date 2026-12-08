// The landing's eval slot, decided at build time from eval/results/summary.json (vite.config.ts reads the file and
// passes the result in as __FERRATA_EVAL__). A score shows only when a tier has finished BOTH the walked run (F) and
// the one-shot text2cypher baseline (T1) on every headline question; anything less is "eval pending". Never a number
// from anywhere else.

export interface EvalHeadline {
  tier: string;
  /** Headline questions scored (the set minus unverifiable ones). */
  questions: number;
  /** Accuracy, 0..1. */
  walked: number;
  oneShot: number;
  /** The agentic baseline (get_schema + read_cypher), when it too is complete. */
  agentic: number | null;
  /** Share of produced queries with any grounding violation (label, type, direction, key, value, syntax), 0..1. */
  walkedOffSchema: number | null;
  oneShotOffSchema: number | null;
}

interface RunMetrics {
  setSize?: number;
  missing?: number;
  scored?: number;
  accuracy?: number | null;
  hallucinationRate?: number | null;
}

const rate = (x: number | null | undefined) => (typeof x === 'number' && Number.isFinite(x) ? x : null);

const complete = (m: RunMetrics | undefined): m is RunMetrics & { accuracy: number; scored: number } =>
  !!m && m.missing === 0 && typeof m.accuracy === 'number' && Number.isFinite(m.accuracy) && typeof m.scored === 'number' && m.scored > 0;

export function evalHeadline(summary: unknown): EvalHeadline | null {
  const results = (summary as { results?: Record<string, { split?: string; headline?: RunMetrics }> } | null)?.results;
  if (!results || typeof results !== 'object') return null;
  for (const tier of ['small', 'strong']) {
    const run = (m: string) => {
      const r = results[`${tier}-${m}`];
      return r && (r.split === undefined || r.split === 'test') ? r.headline : undefined;
    };
    const f = run('F');
    const t1 = run('T1');
    if (!complete(f) || !complete(t1) || f.scored !== t1.scored) continue;
    const t2 = run('T2');
    return {
      tier,
      questions: f.scored,
      walked: f.accuracy,
      oneShot: t1.accuracy,
      agentic: complete(t2) && t2.scored === f.scored ? t2.accuracy : null,
      walkedOffSchema: rate(f.hallucinationRate),
      oneShotOffSchema: rate(t1.hallucinationRate),
    };
  }
  return null;
}

export const pct = (x: number): string => `${Math.round(x * 100)}%`;
