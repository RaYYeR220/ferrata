import {
  confirmWalk,
  Cursor,
  embed,
  ensureLedgerSchema,
  recallRoutes,
  recordWalk,
  type AnswerResult,
  type AnswerSpec,
  type Catalog,
  type Engine,
  type Op,
  type Scalar,
  type WalkState,
} from '@ferrata/core';
import { cursorTools, OPS } from '@ferrata/agent';

type Json = Record<string, unknown>;

export interface SessionOptions {
  engine: Engine;
  catalog: Catalog;
  record: boolean;
  runId?: string;
  log?: (msg: string) => void;
}

const AGGS = ['count', 'collect', 'min', 'max', 'sum', 'avg'];
const isObj = (x: unknown): x is Json => typeof x === 'object' && x !== null && !Array.isArray(x);
const isInt = (x: unknown): x is number => typeof x === 'number' && Number.isInteger(x);
const isScalar = (x: unknown) => ['string', 'number', 'boolean'].includes(typeof x);
const isStr = (x: unknown): x is string => typeof x === 'string' && x.length > 0;
const opt = (x: unknown, t: string) => x === undefined || typeof x === t;

const refusal = (tool: string, message: string) => ({ ok: false as const, refusal: { code: 'bad_args', message: `${tool}: ${message}`, suggestions: [] as unknown[] } });

/** Returns a problem description, or null when the arguments are well formed. */
function problem(tool: string, a: Json): string | null {
  const must = (k: string, ok: boolean, what: string) => (ok ? null : `"${k}" must be ${what}`);
  const filter = () =>
    must('key', isStr(a.key), 'a non-empty string') ??
    must('op', typeof a.op === 'string' && OPS.includes(a.op), `one of ${OPS.join(', ')}`) ??
    (a.op === 'IS NULL' || a.op === 'IS NOT NULL'
      ? null
      : must('value', isScalar(a.value) || (Array.isArray(a.value) && a.value.length > 0 && a.value.every(isScalar)), 'a string, number, boolean or list of them'));
  const goal = must('goal', opt(a.goal, 'string'), 'a string');
  switch (tool) {
    case 'find': return must('text', isStr(a.text), 'a non-empty string') ?? must('label', opt(a.label, 'string'), 'a string') ?? goal;
    case 'start': return must('label', isStr(a.label), 'a non-empty string') ?? goal;
    case 'focus': return must('nodeId', isInt(a.nodeId), 'an integer');
    case 'filter': case 'filter_rel': return filter();
    case 'hop': return must('type', isStr(a.type), 'a non-empty string') ?? must('dir', a.dir === 'out' || a.dir === 'in', '"out" or "in"') ?? must('label', opt(a.label, 'string'), 'a string');
    case 'connect': return must('from', isInt(a.from), 'an integer') ?? must('to', isInt(a.to), 'an integer') ?? must('maxHops', a.maxHops === undefined || isInt(a.maxHops), 'an integer');
    case 'confirm': return must('walkId', isStr(a.walkId), 'a non-empty string');
    case 'answer':
      return (
        must('return', Array.isArray(a.return) && a.return.length > 0 && a.return.every((i) => isObj(i) && typeof i.v === 'string' && opt(i.key, 'string') && opt(i.as, 'string') && opt(i.distinct, 'boolean') && (i.agg === undefined || AGGS.includes(i.agg as string))), 'a non-empty list of {v, key?, agg?, distinct?, as?}') ??
        must('distinct', opt(a.distinct, 'boolean'), 'a boolean') ??
        must('limit', a.limit === undefined || (isInt(a.limit) && a.limit > 0), 'a positive integer') ??
        must('orderBy', a.orderBy === undefined || (Array.isArray(a.orderBy) && a.orderBy.every((i) => isObj(i) && isInt(i.item) && opt(i.desc, 'boolean'))), 'a list of {item, desc?}')
      );
    default: return null;
  }
}

const DESCRIPTIONS: Record<string, string> = {
  find: 'Look up nodes by name; returns every match with its node_id, label and degree.',
  start: 'Begin a walk from every node with a label.',
  focus: 'Begin a walk from one node, by node_id taken from find.',
  look: 'Show the current position again: size, properties, values and hops available.',
  filter: 'Keep only current nodes whose property matches; use a value the menu shows.',
  hop: 'Follow a relationship type to its neighbours.',
  filter_rel: 'Keep only paths whose last relationship has a matching property.',
  back: 'Undo the last step.',
  connect: 'Find short paths between two nodes, by node_id.',
  answer: 'Finish the walk and return rows: say what to return from the current walk, e.g. variable e1.',
  routes: 'Show routes that worked for similar questions before; a hint, not an answer.',
  confirm: 'Mark a recorded walk as a confirmed win (only when the server records walks).',
  reset: 'Drop the current walk and start over.',
};

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: { type: 'object'; properties: Record<string, unknown>; required?: string[] };
}

/** MCP tool definitions: the agent tool schemas, plus goal on find/start, confirm and reset. */
export function toolDefs(): ToolDef[] {
  const goalProp = { type: 'string', description: 'What you are trying to find out, in a sentence. Optional; the first one given is kept.' };
  const base = (cursorTools({ routes: true }) as { function: { name: string; parameters: ToolDef['inputSchema'] } }[]).map((t) => t.function);
  const defs: ToolDef[] = base.map((f) => {
    const props = { ...f.parameters.properties, ...(f.name === 'find' || f.name === 'start' ? { goal: goalProp } : {}) };
    return { name: f.name, description: DESCRIPTIONS[f.name] ?? f.name, inputSchema: { type: 'object', properties: props, required: f.parameters.required ?? [] } };
  });
  defs.push(
    { name: 'confirm', description: DESCRIPTIONS.confirm!, inputSchema: { type: 'object', properties: { walkId: { type: 'string', description: 'walkId returned by answer.' } }, required: ['walkId'] } },
    { name: 'reset', description: DESCRIPTIONS.reset!, inputSchema: { type: 'object', properties: {}, required: [] } },
  );
  return defs;
}

const EMPTY = (goal: string): WalkState => ({ goal, steps: [], pattern: null, cypher: null, frontier: null });

/** Node ids found in answer rows: a node_id column, or nodes carrying a node_id property. */
function nodeIds(rows: AnswerResult['rows']): number[] {
  const out: number[] = [];
  const take = (v: unknown, key?: string) => {
    if (typeof v === 'bigint') v = Number(v);
    if (typeof v === 'number' && Number.isSafeInteger(v) && key && /(^|_)node_?id$/i.test(key)) out.push(v);
    else if (isObj(v)) for (const [k, x] of Object.entries(v)) take(x, k);
  };
  for (const r of rows) for (const [k, v] of Object.entries(r)) take(v, k);
  return out;
}

/** One agent's walk. Sessions share the engine and catalog; each owns its cursor. */
export class WalkSession {
  readonly runId: string | undefined;
  private cursor: Cursor | null = null;
  private goal: string | null = null;
  private lastAnswer: AnswerResult | undefined;
  private lastWalkId: string | undefined;
  private t0 = Date.now();
  private warnedEmbed = false;

  constructor(private readonly o: SessionOptions) {
    this.runId = o.runId;
  }

  state(): WalkState {
    return this.cursor ? this.cursor.state() : EMPTY(this.goal ?? '');
  }

  get answer(): AnswerResult | undefined {
    return this.lastAnswer;
  }

  private cur(goal?: string): Cursor {
    return (this.cursor ??= new Cursor(this.o.engine, this.o.catalog, goal ? { goal } : null));
  }

  async call(tool: string, raw: unknown): Promise<unknown> {
    const a: Json = isObj(raw) ? raw : {};
    if (raw !== undefined && raw !== null && !isObj(raw)) return refusal(tool, 'arguments must be an object');
    const bad = problem(tool, a);
    if (bad) return refusal(tool, bad);
    if ((tool === 'find' || tool === 'start') && typeof a.goal === 'string' && a.goal.trim() && this.goal === null) this.goal = a.goal.trim();
    const goalHere = typeof a.goal === 'string' ? a.goal : undefined;
    const v = a.value as Scalar | Scalar[] | undefined;
    switch (tool) {
      case 'find': return this.cur(goalHere).find(a.text as string, a.label as string | undefined);
      case 'start': return this.cur(goalHere).start(a.label as string);
      case 'focus': return this.cur().focus(a.nodeId as number);
      case 'look': return this.cur().look();
      case 'filter': return this.cur().filter(a.key as string, a.op as Op, v);
      case 'filter_rel': return this.cur().filterRel(a.key as string, a.op as Op, v);
      case 'hop': return this.cur().hop(a.type as string, a.dir as 'out' | 'in', a.label as string | undefined);
      case 'back': return this.cur().back();
      case 'connect': return this.cur().connect(a.from as number, a.to as number, a.maxHops === undefined ? undefined : { maxHops: a.maxHops as number });
      case 'answer': return this.answerStep(a);
      case 'routes': return this.routes();
      case 'confirm': return this.confirm(a.walkId as string);
      case 'reset':
        this.cursor = null;
        this.goal = null;
        this.lastAnswer = undefined;
        this.lastWalkId = undefined;
        this.t0 = Date.now();
        return { ok: true, message: 'Walk cleared. Start again with find or start.' };
      default: return refusal(tool, 'unknown tool');
    }
  }

  private async answerStep(a: Json) {
    const cursor = this.cur();
    const r = await cursor.answer(a as unknown as AnswerSpec);
    if (!r.ok) return r;
    this.lastAnswer = r.result;
    let walkId: string | undefined;
    if (this.o.record) {
      try {
        walkId = await this.recordAnswer(cursor, r.result);
        this.lastWalkId = walkId;
      } catch (e) {
        this.o.log?.(`could not record walk: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return walkId ? { ...r, walkId } : r;
  }

  private async recordAnswer(cursor: Cursor, result: AnswerResult): Promise<string> {
    const state = cursor.state();
    const goal = this.goal ?? '(unspecified)';
    let embedding: Float32Array | undefined;
    try {
      embedding = await embed(goal);
    } catch (e) {
      if (!this.warnedEmbed) {
        this.warnedEmbed = true;
        this.o.log?.(`goal embedding unavailable, recording without it: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    const { walkId } = await recordWalk(
      this.o.engine,
      {
        goal, method: 'ferrata', runId: this.runId, steps: state.steps, pattern: state.pattern, outcome: 'answered',
        cypher: result.cypher, params: result.params, answerNodeIds: nodeIds(result.rows), ms: Date.now() - this.t0,
      },
      embedding,
    );
    return walkId;
  }

  private async routes() {
    if (!this.o.record) return { ok: true, routes: [], note: 'Routes are only available when the server runs with --record.' };
    try {
      const hits = await recallRoutes(this.o.engine, await embed(this.goal ?? this.state().goal ?? '(unspecified)'), 3, 1);
      return { ok: true, routes: hits.map((r) => ({ template: r.template, goal: r.goal, steps: r.steps })) };
    } catch (e) {
      return { ok: true, routes: [], note: `Routes unavailable: ${e instanceof Error ? e.message : String(e)}` };
    }
  }

  private async confirm(walkId: string) {
    if (!this.o.record) return { ok: false, refusal: { code: 'not_recording', message: 'confirm only works when the server runs with --record; nothing was changed.', suggestions: [] } };
    const found = await confirmWalk(this.o.engine, walkId);
    return found ? { ok: true, walkId, confirmed: true } : { ok: false, refusal: { code: 'unknown_walk', message: `no recorded walk with id ${walkId}`, suggestions: [] } };
  }

  static async prepare(engine: Engine, record: boolean): Promise<void> {
    if (!record) return;
    if (engine.readOnly) throw new Error('--record needs a writable store; this one is open read-only');
    await ensureLedgerSchema(engine);
  }
}
