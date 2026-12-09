import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { Budget, LlmClient } from '@ferrata/agent';
import {
  checkGroundingVerified,
  embed as embedGoal,
  nameIndexFor,
  recordWalk,
  type Catalog,
  type Engine,
  type NameIndex,
  type Violation,
} from '@ferrata/core';
import { errText, isTimeout, memoEngine, runQuery, type NormalizedResult } from './exec';
import { compactEntry, collectNodeIds, score } from './score';
import { evalRoot, type Split } from './questions';
import { DIGEST_THRESHOLD, type GoldEntry, type Question } from './types';
import { loadT1Prompt, runT1 } from './methods/t1';
import { runT2 } from './methods/t2';
import { runFerrataMethod, type FerrataOutput } from './methods/ferrata';
import type { MethodOutput } from './methods/common';

export { openBudget, SharedBudget, readBudgetFile } from './budget';

export type Method = 'T1' | 'T2' | 'F' | 'FR';
export type Tier = 'small' | 'strong';

export interface Candidate {
  qid: string;
  method: Method;
  tier: Tier;
  model: string;
  cypher: string | null;
  columns: string[];
  /** Normalized rows; only the first DIGEST_THRESHOLD are kept (see rowCount, rowsDigest). */
  rows: unknown[][];
  /** 'budget' | 'llm: …' | 'agent: …' (method failed) | 'exec: …' | 'timeout: …' (the query failed to run). */
  error?: string;
  calls: number;
  tokensIn: number;
  tokensOut: number;
  usd: number;
  ms: number;
  violations: Violation[];
  correct?: boolean;
  reason?: string;
  params?: Record<string, unknown>;
  rowCount?: number;
  rowsDigest?: { sorted: string; ordered: string };
  /** The result was over the engine's 256 MB value limit and was read in pages (NormalizedResult.paged). */
  paged?: NormalizedResult['paged'];
  /** The method's own error when the query was also run (and `error` holds the run error). */
  methodError?: string;
  /** F / FR: the agent's outcome. */
  outcome?: string;
  /** F / FR: the walk's steps; T2: its tool calls. */
  trace?: unknown[];
  steps?: number;
  walkId?: string;
  routeId?: string | null;
  recordError?: string;
  /** FR train pass: the walk was stored as a win. */
  win?: boolean;
  /** Strong tier: why `usd` is 0 ('subscription': the runs bill a subscription, not an API key). */
  costNote?: string;
  /** Strong tier: tool calls the method made (T2: Relate MCP calls; F: cursor steps), refused ones included. */
  toolCalls?: number;
  /** Strong tier: how the headless session ended when it was not a plain finish (e.g. 'max_turns'). */
  stop?: string;
  /** Strong tier: `claude --version` of the run. */
  claudeVersion?: string;
  at?: string;
}

export interface RunOptions {
  tier: 'small';
  method: Method;
  questions: Question[];
  gold: GoldEntry[];
  engine: Engine;
  catalog: Catalog;
  llm: LlmClient;
  budget: Budget;
  /** The JSONL file, one Candidate per line. */
  out: string;
  resume: boolean;
  /** F / FR: store every walk in the ledger with its questionId (needs a writable engine). */
  record: boolean;
  /** FR train pass: a walk is stored as a win when the scorer marks it correct against the train gold. */
  learn?: boolean;
  /** Overrides (tests). */
  embed?: (text: string) => Promise<Float32Array | undefined>;
  t1Template?: string;
  maxSteps?: number;
  /** Explicit runId for every walk (the pilot's `eval-pilot-<model>`). Wins over `runTag`; no per-question suffix. */
  runId?: string;
  /**
   * Names this run's walks apart from an earlier run's in the same store: runId `eval-<tier>-<method>-<tag>[-train].<qid>`
   * (one runId per question). Validate a CLI value with `validRunTag` first. Ignored when `runId` is set.
   */
  runTag?: string;
  onCandidate?: (c: Candidate, i: number, n: number) => void;
}

/** Every line of a results file, budget-stopped ones included (runEval drops those and runs them again). */
export function readCandidates(file: string): Candidate[] {
  if (!existsSync(file)) return [];
  const out: Candidate[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    out.push(JSON.parse(line) as Candidate);
  }
  return out;
}

const isFerrata = (m: Method) => m === 'F' || m === 'FR';

/**
 * Grounding check, the query's run (unless the method already ran it) and the score, into `c`. Every method and tier
 * goes through this one function. `grounding` is a memoized engine (memoEngine) shared across a run's questions.
 */
export async function scoreCandidate(
  c: Candidate,
  m: Pick<MethodOutput, 'cypher' | 'params' | 'result' | 'execError' | 'error'>,
  o: { question: Question; gold?: GoldEntry; engine: Engine; catalog: Catalog; grounding: Engine },
): Promise<void> {
  let result: NormalizedResult | null = null;
  let runError: string | undefined;
  if (m.cypher) {
    c.violations = (await checkGroundingVerified(m.cypher, o.catalog, o.grounding)).violations;
    if (m.result) result = m.result;
    else if (m.execError) runError = m.execError;
    else {
      try {
        result = await runQuery(o.engine, m.cypher, m.params);
      } catch (e) {
        runError = errText(e);
      }
    }
  }
  if (runError !== undefined) {
    c.error = `${isTimeout(runError) ? 'timeout' : 'exec'}: ${runError}`.slice(0, 2000);
    if (m.error) c.methodError = m.error;
  } else if (m.error) c.error = m.error;

  if (o.gold) {
    const s = score(o.gold, result, o.question.cypher);
    c.correct = s.correct;
    c.reason = s.reason;
  }
  if (result) {
    c.columns = result.columns;
    c.rowCount = result.rows.length;
    if (result.rows.length > DIGEST_THRESHOLD) {
      const d = compactEntry({ id: o.question.id, status: 'ok', columns: result.columns, rows: result.rows, ms: 0, fetchedAt: '' });
      c.rowsDigest = d.rowsDigest;
      c.rows = result.rows.slice(0, DIGEST_THRESHOLD);
    } else c.rows = result.rows;
    if (result.paged) c.paged = result.paged;
  }
}

/** Every question of `o.questions`, in order: earlier results are kept (resume), the rest are run. Stops at the cap. */
export async function runEval(o: RunOptions): Promise<Candidate[]> {
  if (o.record && !isFerrata(o.method)) throw new Error('record applies to F and FR only');
  if (o.record && o.engine.readOnly) throw new Error('record needs a writable engine; open the store without --read-only');
  if (o.learn && !(o.method === 'FR' && o.record)) throw new Error('learn is the FR train pass: method FR with record');

  mkdirSync(dirname(o.out), { recursive: true });
  const prior = o.resume ? readCandidates(o.out) : [];
  // Resuming adds to a run of this method and model only; another run's lines would be taken as done.
  const other = prior.find((c) => c.method !== o.method || (c.model !== undefined && c.model !== o.llm.model));
  if (other) {
    throw new Error(`${o.out} holds ${other.method} ${other.model} lines; this run is ${o.method} ${o.llm.model}: pass --fresh to start it over, or --out for another file`);
  }
  const kept = prior.filter((c) => c.error !== 'budget');
  if (!o.resume || kept.length !== prior.length) writeFileSync(o.out, kept.map((c) => JSON.stringify(c) + '\n').join(''));
  const done = new Map(kept.map((c) => [c.qid, c]));

  const goldById = new Map(o.gold.map((g) => [g.id, g]));
  const grounding = memoEngine(o.engine);
  const template = o.method === 'T1' ? (o.t1Template ?? loadT1Prompt()) : '';
  let names: NameIndex | undefined;
  if (isFerrata(o.method) && o.questions.some((q) => !done.has(q.id))) {
    // Built before the first question so every question sees the same index (and no question pays for it).
    names = await nameIndexFor(o.engine, o.catalog.labels.map((l) => l.name)).promise;
  }
  const embed = o.embed ?? embedGoal;
  const labels = o.catalog.labels.map((l) => l.name);
  const runBase = o.runId ?? `eval-${o.tier}-${o.method}${o.runTag ? `-${o.runTag}` : ''}${o.learn ? '-train' : ''}`;

  const results: Candidate[] = [];
  for (const [i, q] of o.questions.entries()) {
    const prev = done.get(q.id);
    if (prev) {
      results.push(prev);
      continue;
    }
    const t0 = performance.now();
    let m: MethodOutput;
    if (o.method === 'T1') m = await runT1({ question: q.question, llm: o.llm, budget: o.budget, template });
    else if (o.method === 'T2') m = await runT2({ question: q.question, llm: o.llm, budget: o.budget, engine: o.engine, catalog: o.catalog });
    else m = await runFerrataMethod({ question: q.question, llm: o.llm, budget: o.budget, engine: o.engine, catalog: o.catalog, names, routes: o.method === 'FR', maxSteps: o.maxSteps });

    const c: Candidate = {
      qid: q.id, method: o.method, tier: o.tier, model: o.llm.model, cypher: m.cypher, columns: [], rows: [],
      calls: m.calls, tokensIn: m.tokensIn, tokensOut: m.tokensOut, usd: m.usd, ms: 0, violations: [],
    };
    if (m.params && Object.keys(m.params).length) c.params = m.params;
    const fm = isFerrata(o.method) ? (m as FerrataOutput) : null;
    if (fm) {
      c.outcome = fm.outcome;
      c.steps = fm.agent.state.steps.length;
      c.trace = fm.agent.state.steps.map((s) => ({ op: s.op, args: s.args, ok: s.ok, ...(s.refusal ? { refusal: s.refusal } : {}), frontier: s.frontier, ms: s.ms }));
    } else if (m.trace?.length) c.trace = m.trace;

    if (m.error === 'budget') {
      c.error = 'budget';
      c.ms = Math.round(performance.now() - t0);
      c.at = new Date().toISOString();
      appendFileSync(o.out, JSON.stringify(c) + '\n');
      results.push(c);
      o.onCandidate?.(c, i, o.questions.length);
      break; // the shared cap is reached: the run stops here
    }

    await scoreCandidate(c, m, { question: q, gold: goldById.get(q.id), engine: o.engine, catalog: o.catalog, grounding });

    if (o.record && fm) {
      const st = fm.agent.state;
      const win = o.learn ? c.correct === true : undefined;
      try {
        const emb = fm.outcome === 'answered' && st.pattern ? await embed(q.question) : undefined;
        const answerIds = fm.agent.answer ? [...collectNodeIds(fm.agent.answer.rows).values()] : [];
        const w = await recordWalk(
          o.engine,
          {
            goal: q.question, method: 'ferrata', model: o.llm.model, runId: o.runTag ? `${runBase}.${q.id}` : runBase, questionId: q.id, steps: st.steps, pattern: st.pattern,
            outcome: fm.outcome, cypher: fm.agent.answer?.cypher, params: fm.agent.answer?.params, answerNodeIds: answerIds as number[],
            tokensIn: c.tokensIn, tokensOut: c.tokensOut, usd: c.usd, ms: fm.agent.ms, ...(win !== undefined ? { win } : {}),
          },
          emb,
          { labels },
        );
        c.walkId = w.walkId;
        c.routeId = w.routeId;
        if (win !== undefined) c.win = win;
      } catch (e) {
        c.recordError = errText(e).slice(0, 500);
      }
    }

    c.ms = Math.round(performance.now() - t0);
    c.at = new Date().toISOString();
    appendFileSync(o.out, JSON.stringify(c) + '\n');
    results.push(c);
    o.onCandidate?.(c, i, o.questions.length);
  }
  return results;
}

// ---------------------------------------------------------------- sets and pilot

export const resultsDir = (): string => join(evalRoot, 'results');

/** A `--run-tag` value: letters, digits, `-` and `_`, not empty and not a swallowed flag. Both tiers use it. */
export function validRunTag(tag: string | undefined): string | undefined {
  if (tag === undefined) return undefined;
  if (tag === '' || tag.startsWith('--') || !/^[A-Za-z0-9_-]+$/.test(tag)) {
    throw new Error(`--run-tag needs a value of letters, digits, - or _ (got ${JSON.stringify(tag)})`);
  }
  return tag;
}

/**
 * Where `eval run` writes. By default the committed runs in eval/results (`--fresh` truncates them), which is how the
 * reported runs were made. `out` (the `--out <file>` flag) sends a re-run to a scratch file instead, relative paths
 * from the current directory; FR's train pass goes next to it as `<name>-train.jsonl`. A run tag without `out`
 * writes `small-<method>.<tag>.jsonl` (train: `small-<method>.<tag>-train.jsonl`), never the untagged file.
 */
export function runOutputs(method: Method, repeat: boolean, out?: string, tag?: string): { test: string; train: string } {
  if (out) {
    const test = resolve(out);
    return { test, train: test.replace(/(\.jsonl)?$/i, '-train.jsonl') };
  }
  if (tag) {
    // A tagged repeat is `small-<method>.<tag>-repeat.jsonl`, the name the report pairs with `small-<method>.<tag>`.
    const base = `small-${method}.${tag}${repeat ? '-repeat' : ''}`;
    return { test: join(resultsDir(), `${base}.jsonl`), train: join(resultsDir(), `small-${method}.${tag}-train.jsonl`) };
  }
  return {
    test: join(resultsDir(), `small-${method}${repeat ? '-repeat' : ''}.jsonl`),
    train: join(resultsDir(), 'small-FR-train.jsonl'),
  };
}

/** Refuses to write a result file that scripts/facts.json pins (a pinned run is evidence; re-run into another file). */
export function assertNotPinned(
  files: string[],
  factsFile = join(evalRoot, '..', 'scripts', 'facts.json'),
  hint = 'pass --out (or a new --run-tag) to write another file',
): void {
  if (!existsSync(factsFile)) return;
  const pins = Object.keys((JSON.parse(readFileSync(factsFile, 'utf8')) as { eval?: { pins?: Record<string, string> } }).eval?.pins ?? {});
  const pinned = new Set(pins.map((p) => resolve(dirname(factsFile), '..', p).toLowerCase()));
  for (const f of files) {
    if (pinned.has(resolve(f).toLowerCase())) throw new Error(`${f} is pinned in scripts/facts.json: ${hint}`);
  }
}
export const budgetPath = (): string => join(evalRoot, '.cache', 'budget.json');
export const SMALL_MODELS = ['llama-3.2-3b', 'qwen-4-35b-a3b'] as const;
export const CAP_USD = 20;

/** Question ids marked headline for a split (eval/gold/headline-set.json). */
export function loadHeadline(split: Split): Set<string> {
  const h = JSON.parse(readFileSync(join(evalRoot, 'gold', 'headline-set.json'), 'utf8')) as Record<string, { items: { id: string; headline: boolean }[] }>;
  return new Set((h[split]?.items ?? []).filter((i) => i.headline).map((i) => i.id));
}

export interface PilotModel {
  model: string;
  questions: number;
  answered: number;
  correct: number;
  errors: number;
  calls: number;
  tokensIn: number;
  tokensOut: number;
  usd: number;
  ms: number;
  perQuestion: { qid: string; outcome?: string; correct?: boolean; reason?: string; calls: number; usd: number; ms: number; error?: string; cypher: string | null }[];
}

export function summarizePilot(model: string, cands: Candidate[]): PilotModel {
  const sum = (f: (c: Candidate) => number) => cands.reduce((n, c) => n + f(c), 0);
  return {
    model,
    questions: cands.length,
    answered: cands.filter((c) => c.outcome === 'answered').length,
    correct: cands.filter((c) => c.correct).length,
    errors: cands.filter((c) => c.error).length,
    calls: sum((c) => c.calls),
    tokensIn: sum((c) => c.tokensIn),
    tokensOut: sum((c) => c.tokensOut),
    usd: sum((c) => c.usd),
    ms: sum((c) => c.ms),
    perQuestion: cands.map((c) => ({ qid: c.qid, outcome: c.outcome, correct: c.correct, reason: c.reason, calls: c.calls, usd: c.usd, ms: c.ms, error: c.error, cypher: c.cypher })),
  };
}

/** More answered wins; a tie goes to the cheaper (pilot spend, then list price). */
export function chooseModel(pilot: PilotModel[], listPrice: (model: string) => number): PilotModel {
  return [...pilot].sort((a, b) => b.answered - a.answered || a.usd - b.usd || listPrice(a.model) - listPrice(b.model))[0]!;
}

export async function runPilot(o: {
  questions: Question[];
  gold: GoldEntry[];
  engine: Engine;
  catalog: Catalog;
  budget: Budget;
  models: readonly string[];
  llmFor: (model: string) => LlmClient;
  listPrice: (model: string) => number;
  dir?: string;
  resume?: boolean;
  onCandidate?: RunOptions['onCandidate'];
}): Promise<{ pilot: PilotModel[]; choice: PilotModel }> {
  const dir = o.dir ?? resultsDir();
  const pilot: PilotModel[] = [];
  for (const model of o.models) {
    const cands = await runEval({
      tier: 'small', method: 'F', questions: o.questions, gold: o.gold, engine: o.engine, catalog: o.catalog,
      llm: o.llmFor(model), budget: o.budget, out: join(dir, `pilot-${model}.jsonl`), resume: o.resume ?? true, record: false,
      runId: `eval-pilot-${model}`, onCandidate: o.onCandidate,
    });
    pilot.push(summarizePilot(model, cands));
  }
  const choice = chooseModel(pilot, o.listPrice);
  const at = new Date().toISOString();
  const rule = 'more answered (runFerrata outcome) wins; a tie goes to the cheaper by pilot spend, then by list price';
  writeFileSync(join(dir, 'pilot.json'), JSON.stringify({ at, method: 'F', questions: o.questions.map((q) => q.id), rule, models: pilot }, null, 1) + '\n');
  writeFileSync(
    join(dir, 'model-choice.json'),
    JSON.stringify({ tier: 'small', model: choice.model, decidedAt: at, rule, pilot: pilot.map(({ perQuestion: _p, ...rest }) => rest) }, null, 1) + '\n',
  );
  return { pilot, choice };
}
