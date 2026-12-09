// Replays: a recorded walk's steps, run again one at a time through a fresh cursor on this page's engine.
// Ledger walks are read from the store itself (Walk -[:STEP]-> Step); eval walks come with the build's results.
import type { AnswerResult, ConnectResult, Engine, FindResult, Menu, Refusal } from '@ferrata/core';
import { describeStep, WalkSession, type Frame, type WalkContext } from './walk';

export interface RecordedStep {
  op: string;
  args: unknown;
  ok: boolean;
  /** Refusal code when the step was refused at record time. */
  refusal?: string | null;
  frontier?: number | null;
  ms?: number;
}

export interface ReplayItem {
  id: string;
  source: 'ledger' | 'eval';
  goal: string;
  method: string;
  model: string | null;
  outcome: string | null;
  steps: number;
  questionId: string | null;
  /** The eval run a ledger walk was recorded in (Walk.runId), if any. */
  runId?: string | null;
  /** Eval walks: their verdict against gold; ledger walks: confirmed by a person. */
  correct: boolean | null;
  at: string | null;
  cypher: string | null;
  /** Eval walks carry their steps; ledger walks load them from the store. */
  recorded?: RecordedStep[];
  /** Eval walks: the baselines' queries for the same question, with their grounding violations. */
  baselines?: Record<
    string,
    {
      cypher: string;
      violations: { kind: string; token: string; detail: string }[];
      correct: boolean;
      reason: string | null;
      error: string | null;
      model: string;
    }
  >;
  tokens?: { in: number; out: number };
}

export interface Snapshot {
  /** Steps applied. */
  k: number;
  cypher: string | null;
  params: Record<string, unknown> | null;
  menu: Menu | null;
  frames: Frame[];
  step: { op: string; text: string; recordedOk: boolean; recordedRefusal: string | null; ok: boolean; refusal: Refusal | null } | null;
  hits: FindResult | null;
  paths: ConnectResult | null;
  answer: AnswerResult | null;
}

const num = (v: unknown) => (typeof v === 'bigint' ? Number(v) : typeof v === 'number' ? v : v == null ? null : Number(v));
const parse = (v: unknown) => {
  if (typeof v !== 'string') return v ?? {};
  try {
    return JSON.parse(v);
  } catch {
    return {};
  }
};

/**
 * The eval run (results/*.jsonl name) and question a ledger walk's runId stands for, or null for a walk that is not
 * an eval walk. The runner writes `<run>` or `<run>.<question id>`; the ledger names the runs by their engine
 * ("-v2"), the results by their file (`small-F.v2`, and `small-FR` for the first FR run, which ran on the v2 engine).
 */
export function evalRunOf(runId: string | null | undefined): { run: string; qid: string | null } | null {
  const m = /^eval-(small|strong)-(T1|T2|F|FR)(-v\d+)?(?:-train)?(?:\.(.+))?$/.exec(runId ?? '');
  if (!m || /-train/.test(runId!.split('.')[0]!)) return null;
  const [, tier, method, v2, qid] = m;
  const run = method === 'FR' ? `${tier}-FR` : `${tier}-${method}${v2 ? `.${v2.slice(1)}` : ''}`;
  return { run, qid: qid ?? null };
}

/** Walks recorded in this store's ledger, newest first. A store without a ledger has none; a failed read throws. */
export async function ledgerWalks(engine: Engine): Promise<ReplayItem[]> {
  const rows = (
    await engine.query(
      `MATCH (w:Walk)
RETURN w.id AS id, w.goal AS goal, w.method AS method, w.model AS model, w.questionId AS questionId, w.outcome AS outcome,
       w.steps AS steps, w.runId AS runId, w.startedAt AS startedAt, w.cypher AS cypher, w.confirmed AS confirmed
ORDER BY startedAt DESC
LIMIT 200`,
    )
  ).rows;
  return rows.map((r) => ({
    id: String(r.id),
    source: 'ledger' as const,
    goal: String(r.goal ?? ''),
    method: String(r.method ?? 'human'),
    model: r.model == null ? null : String(r.model),
    outcome: r.outcome == null ? null : String(r.outcome),
    steps: num(r.steps) ?? 0,
    questionId: r.questionId == null ? null : String(r.questionId),
    runId: r.runId == null ? null : String(r.runId),
    correct: r.confirmed === true ? true : null,
    at: r.startedAt == null ? null : String(r.startedAt),
    cypher: r.cypher == null ? null : String(r.cypher),
  }));
}

/** A ledger walk's steps, in order. */
export async function ledgerSteps(engine: Engine, walkId: string): Promise<RecordedStep[]> {
  const r = await engine.query(
    `MATCH (w:Walk {id: $id})-[s:STEP]->(st:Step)
RETURN s.i AS i, st.op AS op, st.args AS args, st.ok AS ok, st.refused AS refused, st.frontier AS frontier, st.ms AS ms
ORDER BY i`,
    { id: walkId },
  );
  return r.rows.map((x) => ({
    op: String(x.op),
    args: parse(x.args),
    ok: x.ok === true,
    refusal: x.refused == null ? null : String(x.refused),
    frontier: num(x.frontier),
    ms: num(x.ms) ?? 0,
  }));
}

/**
 * A recorded walk stepped through on this engine. The cursor runs each step once, in order; going back shows
 * the snapshot already taken, so a replay is cheap to scrub.
 */
export class ReplaySession {
  readonly session: WalkSession;
  private readonly snaps: Snapshot[];

  constructor(
    ctx: WalkContext,
    readonly item: ReplayItem,
    readonly steps: RecordedStep[],
  ) {
    this.session = new WalkSession(ctx, item.goal);
    this.snaps = [{ k: 0, cypher: null, params: null, menu: null, frames: [], step: null, hits: null, paths: null, answer: null }];
  }

  get length(): number {
    return this.steps.length;
  }

  /** Steps already run here. */
  get executed(): number {
    return this.snaps.length - 1;
  }

  private chain: Promise<unknown> = Promise.resolve();

  /** The snapshot after `k` steps. Calls run one after another (a fast scrub must not interleave cursor steps). */
  to(k: number): Promise<Snapshot> {
    const run = this.chain.then(() => this.advance(k));
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async advance(k: number): Promise<Snapshot> {
    const want = Math.max(0, Math.min(this.steps.length, k));
    while (this.executed < want) {
      const rec = this.steps[this.executed]!;
      const s = this.session;
      s.hits = null;
      s.paths = null;
      const r = await s.step(rec.op, rec.args);
      const compiled = rec.op === 'answer' && r.ok && s.answer ? { cypher: s.answer.cypher, params: s.answer.params } : s.compiled();
      this.snaps.push({
        k: this.executed + 1,
        cypher: compiled?.cypher ?? null,
        params: compiled?.params ?? null,
        menu: s.menu,
        frames: [...s.frames],
        step: {
          op: rec.op,
          text: describeStep(rec.op, rec.args),
          recordedOk: rec.ok,
          recordedRefusal: rec.refusal ?? null,
          ok: r.ok,
          refusal: r.ok ? null : r.refusal,
        },
        hits: rec.op === 'find' ? s.hits : null,
        paths: rec.op === 'connect' ? s.paths : null,
        answer: rec.op === 'answer' && r.ok ? s.answer : null,
      });
    }
    return this.snaps[want]!;
  }
}
