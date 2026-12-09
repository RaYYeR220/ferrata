import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { goldPath, loadQuestions, type Split } from './questions';
import { isUnverifiable } from './score';
import type { GoldEntry } from './types';
import { loadHeadline, readCandidates, type Candidate } from './run';

export interface Metrics {
  /** Questions in the set. */
  setSize: number;
  /** Questions in the set with a result line (budget-stopped lines do not count). */
  n: number;
  missing: number;
  /** LIMIT-without-ORDER-BY questions whose gold pool was truncated: neither right nor wrong. */
  unverifiable: number;
  scored: number;
  correct: number;
  /** correct / scored. */
  accuracy: number | null;
  /** Correct only through the ORDER BY reordering rule (any reordering of the same rows). Included in `correct`. */
  matchTieOrder: number;
  /** Questions where the method produced a query. */
  produced: number;
  producedRate: number | null;
  /** Produced queries with at least one grounding violation. */
  hallucinated: number;
  /** hallucinated / produced. */
  hallucinationRate: number | null;
  violationsByKind: Record<string, number>;
  /** Produced queries that failed to run (error or 60 s timeout). */
  invalid: number;
  timeouts: number;
  /** invalid / produced. */
  invalidRate: number | null;
  /** Produced queries that ran and returned no rows. */
  empty: number;
  /** empty / produced. */
  emptyRate: number | null;
  /** The method itself failed (LLM transport or agent error). */
  methodErrors: number;
  meanCalls: number | null;
  meanTokensIn: number | null;
  meanTokensOut: number | null;
  meanUsd: number | null;
  meanMs: number | null;
  totalUsd: number;
}

const ratio = (a: number, b: number) => (b > 0 ? a / b : null);
const mean = (xs: number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null);
const isRunError = (e?: string) => !!e && (e.startsWith('exec:') || e.startsWith('timeout:'));

/**
 * `unverifiableIds`: the set's questions that cannot be checked (scored `unverifiable` from the gold alone), so a line
 * scored before that rule came first (a failed query read as `no_candidate`) still leaves the denominator.
 */
export function metrics(cands: Candidate[], set: Set<string>, unverifiableIds: ReadonlySet<string> = new Set()): Metrics {
  const cs = cands.filter((c) => set.has(c.qid) && c.error !== 'budget');
  const produced = cs.filter((c) => c.cypher);
  const hallucinated = produced.filter((c) => c.violations.length > 0);
  const byKind: Record<string, number> = {};
  for (const c of hallucinated) for (const v of new Set(c.violations.map((x) => x.kind))) byKind[v] = (byKind[v] ?? 0) + 1;
  const invalid = produced.filter((c) => isRunError(c.error));
  const unverifiable = cs.filter((c) => c.reason === 'unverifiable' || unverifiableIds.has(c.qid)).length;
  const correct = cs.filter((c) => c.correct).length;
  return {
    setSize: set.size,
    n: cs.length,
    missing: set.size - cs.length,
    unverifiable,
    scored: cs.length - unverifiable,
    correct,
    accuracy: ratio(correct, cs.length - unverifiable),
    matchTieOrder: cs.filter((c) => c.reason === 'match_tie_order').length,
    produced: produced.length,
    producedRate: ratio(produced.length, cs.length),
    hallucinated: hallucinated.length,
    hallucinationRate: ratio(hallucinated.length, produced.length),
    violationsByKind: byKind,
    invalid: invalid.length,
    timeouts: invalid.filter((c) => c.error!.startsWith('timeout:')).length,
    invalidRate: ratio(invalid.length, produced.length),
    empty: produced.filter((c) => !isRunError(c.error) && (c.rowCount ?? c.rows.length) === 0).length,
    emptyRate: ratio(produced.filter((c) => !isRunError(c.error) && (c.rowCount ?? c.rows.length) === 0).length, produced.length),
    methodErrors: cs.filter((c) => c.methodError || /^(llm|agent):/.test(c.error ?? '')).length,
    meanCalls: mean(cs.map((c) => c.calls)),
    meanTokensIn: mean(cs.map((c) => c.tokensIn)),
    meanTokensOut: mean(cs.map((c) => c.tokensOut)),
    meanUsd: mean(cs.map((c) => c.usd)),
    meanMs: mean(cs.map((c) => c.ms)),
    totalUsd: cs.reduce((s, c) => s + c.usd, 0),
  };
}

/** The last line per question wins (a resumed run appends). */
function latest(cands: Candidate[]): Candidate[] {
  const m = new Map<string, Candidate>();
  for (const c of cands) if (c.error !== 'budget' || !m.has(c.qid)) m.set(c.qid, c);
  return [...m.values()];
}

// `.vN` marks a later run on a fixed cursor (`small-F.v2.jsonl`, `strong-F.v3.jsonl`); `.r2`/`.r3` are its unrecorded repeats.
const RUN_FILE = /^(small|strong)-(T1|T2|F|FR)(\.v\d+)?(-train)?\.jsonl$/;
const REPEAT_FILE = /^(small|strong)-(T1|T2|F|FR)(\.v\d+)?(-repeat|\.r\d+)\.jsonl$/;

export const DEFINITIONS = {
  sets:
    'headline = test questions with gold status ok AND Relate parity identical AND not unverifiable (eval/gold/headline-set.json); goldOk = every test question with gold status ok.',
  accuracy: 'correct / scored; scored = questions with a result line minus unverifiable ones; a question without a query counts as wrong.',
  matchTieOrder: 'correct answers that matched only through the ORDER BY reordering rule (any reordering of the same rows); already inside correct.',
  hallucinationRate: 'produced queries with any grounding violation (label, rel type, direction, property key, enum literal for = / IN, syntax) / produced queries.',
  invalidRate: 'produced queries that failed to run on the full store (error or 60 s timeout) / produced queries.',
  emptyRate: 'produced queries that ran and returned 0 rows / produced queries.',
  means: 'per question with a result line: LLM calls, tokens in/out, USD, wall ms (method plus final query run).',
  variance: 'agreement = share of questions in both the run and its repeat with the same correctness.',
  generatedAt: 'the newest result line (`at`) among the files summarised, so the same results always give a byte-identical summary.',
};

/** eval/results/summary.json: per tier × method, on the headline set and on every gold-ok question. */
export async function writeSummary(resultsDir: string): Promise<void> {
  const files = existsSync(resultsDir) ? readdirSync(resultsDir).sort() : [];
  const sets: Record<string, { headline: Set<string>; goldOk: Set<string>; unverifiable: Set<string>; excluded: { id: string; status: string }[] }> = {};
  const setsFor = (split: Split) => {
    if (!sets[split]) {
      const gold = JSON.parse(readFileSync(goldPath(split), 'utf8')) as GoldEntry[];
      const cypher = new Map(loadQuestions(split).map((q) => [q.id, q.cypher]));
      sets[split] = {
        headline: loadHeadline(split),
        goldOk: new Set(gold.filter((g) => g.status === 'ok').map((g) => g.id)),
        unverifiable: new Set(gold.filter((g) => isUnverifiable(g, cypher.get(g.id) ?? '')).map((g) => g.id)),
        excluded: gold.filter((g) => g.status !== 'ok').map((g) => ({ id: g.id, status: g.status })),
      };
    }
    return sets[split]!;
  };
  setsFor('test');

  const results: Record<string, unknown> = {};
  const runs = new Map<string, Candidate[]>();
  // Dated by its inputs, not the clock: regenerating from the same results gives the same bytes.
  let newest: string | null = null;
  const seen = (cs: Candidate[]) => {
    for (const c of cs) if (c.at && (newest === null || c.at > newest)) newest = c.at;
    return cs;
  };
  for (const f of files) {
    const m = RUN_FILE.exec(f);
    if (!m) continue;
    const name = f.replace(/\.jsonl$/, '');
    const split: Split = m[4] ? 'train-sample' : 'test';
    const cands = latest(seen(readCandidates(join(resultsDir, f))));
    runs.set(name, cands);
    const s = setsFor(split);
    results[name] = {
      tier: m[1],
      method: m[2],
      split,
      models: [...new Set(cands.map((c) => c.model))],
      headline: metrics(cands, s.headline, s.unverifiable),
      goldOk: metrics(cands, s.goldOk, s.unverifiable),
      budgetStopped: cands.filter((c) => c.error === 'budget').length,
    };
  }

  const variance: Record<string, unknown> = {};
  for (const f of files) {
    const m = REPEAT_FILE.exec(f);
    if (!m) continue;
    const name = `${m[1]}-${m[2]}${m[3] ?? ''}`;
    const main = new Map((runs.get(name) ?? []).map((c) => [c.qid, c]));
    const rep = latest(seen(readCandidates(join(resultsDir, f)))).filter((c) => c.error !== 'budget' && main.has(c.qid));
    const same = rep.filter((c) => !!c.correct === !!main.get(c.qid)!.correct).length;
    const sameCypher = rep.filter((c) => (c.cypher ?? '').trim() === (main.get(c.qid)!.cypher ?? '').trim()).length;
    variance[m[4] === '-repeat' ? name : `${name}${m[4]}`] = { common: rep.length, agreement: ratio(same, rep.length), sameCypher: ratio(sameCypher, rep.length) };
  }

  const summary = {
    generatedAt: newest,
    definitions: DEFINITIONS,
    sets: Object.fromEntries(
      Object.entries(sets).map(([k, s]) => [k, { headline: s.headline.size, goldOk: s.goldOk.size, excludedByGold: s.excluded }]),
    ),
    results,
    variance,
  };
  writeFileSync(join(resultsDir, 'summary.json'), JSON.stringify(summary, null, 1) + '\n');
}
