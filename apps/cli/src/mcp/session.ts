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
import { capAnswer, checkArgs, cursorTools, SYSTEM_PROMPT } from '@ferrata/agent';

type Json = Record<string, unknown>;

export interface SessionOptions {
  engine: Engine;
  catalog: Catalog;
  record: boolean;
  runId?: string;
  log?: (msg: string) => void;
}

const isObj = (x: unknown): x is Json => typeof x === 'object' && x !== null && !Array.isArray(x);

const refusal = (tool: string, message: string) => ({ ok: false as const, refusal: { code: 'bad_args', message: `${tool}: ${message}`, suggestions: [] as unknown[] } });

/** Shared argument checks, plus the MCP-only extras (goal, confirm, reset). */
function problem(tool: string, a: Json): string | null {
  if (tool === 'confirm') return typeof a.walkId === 'string' && a.walkId ? null : '"walkId" must be a non-empty string';
  if (tool === 'reset') return null;
  const bad = checkArgs(tool, a);
  if (bad) return bad;
  if ((tool === 'find' || tool === 'start') && a.goal !== undefined && typeof a.goal !== 'string') return '"goal" must be a string';
  return null;
}

/** The MCP-only tools; every cursor tool carries the agent's own text (cursorTools). */
const EXTRA_DESCRIPTIONS = {
  confirm: 'Mark a recorded walk as a confirmed win (only when the server records walks).',
  reset: 'Drop the current walk and start over.',
};

const NO_TEXT_REPLY = 'Never reply with plain text.';

/**
 * What the server's instructions leave out of the agent's system prompt, deleted and never reworded. Both belong to
 * the agent's own loop: `line` describes it (one rendered message per turn, one tool call per turn), and `sentence`
 * keeps that loop from ending without a tool call. An MCP client runs its own loop and answers a person, so it must
 * be free to present rows or explain a refusal in text.
 */
export const MCP_DROPPED: { readonly line: string; readonly sentence: string } = {
  line: SYSTEM_PROMPT.split('\n').find((l) => l.startsWith('Every turn you see the goal, the steps taken so far')) ?? '',
  sentence: SYSTEM_PROMPT.includes(NO_TEXT_REPLY) ? NO_TEXT_REPLY : '',
};

/** The server's `instructions` (MCP initialize): the frozen agent SYSTEM_PROMPT minus MCP_DROPPED, otherwise verbatim. */
export function mcpInstructions(): string {
  return SYSTEM_PROMPT.split('\n')
    .filter((l) => l !== MCP_DROPPED.line)
    .map((l) => (MCP_DROPPED.sentence ? l.replace(` ${MCP_DROPPED.sentence}`, '') : l))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n');
}

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: { type: 'object'; properties: Record<string, unknown>; required?: string[] };
}

/**
 * MCP tool definitions: the agent's tools as the evaluated agent sees them (cursorTools: names, descriptions and
 * argument schemas), plus the optional goal on find/start, and confirm and reset.
 */
export function toolDefs(): ToolDef[] {
  const goalProp = { type: 'string', description: 'What you are trying to find out, in a sentence. Optional; the first one given is kept.' };
  const base = (cursorTools({ routes: true }) as { function: { name: string; description: string; parameters: ToolDef['inputSchema'] } }[]).map((t) => t.function);
  const defs: ToolDef[] = base.map((f) => {
    const props = { ...f.parameters.properties, ...(f.name === 'find' || f.name === 'start' ? { goal: goalProp } : {}) };
    return { name: f.name, description: f.description, inputSchema: { type: 'object', properties: props, required: f.parameters.required ?? [] } };
  });
  defs.push(
    { name: 'confirm', description: EXTRA_DESCRIPTIONS.confirm, inputSchema: { type: 'object', properties: { walkId: { type: 'string', description: 'walkId returned by answer.' } }, required: ['walkId'] } },
    { name: 'reset', description: EXTRA_DESCRIPTIONS.reset, inputSchema: { type: 'object', properties: {}, required: [] } },
  );
  return defs;
}

const ANSWER_ROWS = 50;
const ANSWER_CHARS = 20_000;
export type CappedRows = ReturnType<typeof capAnswer<AnswerResult>>;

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
  private lastAnswer: CappedRows | undefined;
  private chain: Promise<unknown> = Promise.resolve();
  private lastWalkId: string | undefined;
  private t0 = Date.now();
  private warnedEmbed = false;

  constructor(private readonly o: SessionOptions) {
    this.runId = o.runId;
  }

  state(): WalkState {
    return this.cursor ? this.cursor.state() : EMPTY(this.goal ?? '');
  }

  get answer(): CappedRows | undefined {
    return this.lastAnswer;
  }

  /** What /runs keeps once the session is over. */
  snapshot(): { state: WalkState; answer?: CappedRows } {
    return { state: this.state(), ...(this.lastAnswer ? { answer: this.lastAnswer } : {}) };
  }

  /** Drops the cursor and the answer; the session is finished. */
  dispose(): void {
    this.cursor = null;
    this.lastAnswer = undefined;
  }

  private cur(goal?: string): Cursor {
    return (this.cursor ??= new Cursor(this.o.engine, this.o.catalog, goal ? { goal } : null));
  }

  /** Calls run one at a time, in arrival order. */
  call(tool: string, raw: unknown): Promise<unknown> {
    const run = this.chain.then(() => this.dispatch(tool, raw));
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async dispatch(tool: string, raw: unknown): Promise<unknown> {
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
    const capped = capAnswer(r.result, { rows: ANSWER_ROWS, chars: ANSWER_CHARS });
    this.lastAnswer = capped;
    let walkId: string | undefined;
    if (this.o.record) {
      try {
        walkId = await this.recordAnswer(cursor, r.result);
        this.lastWalkId = walkId;
      } catch (e) {
        this.o.log?.(`could not record walk: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return { ok: true as const, result: capped, ...(walkId ? { walkId } : {}) };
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
        cypher: result.cypher, params: result.params, ...(result.paged ? { paged: result.paged } : {}), answerNodeIds: nodeIds(result.rows), ms: Date.now() - this.t0,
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
