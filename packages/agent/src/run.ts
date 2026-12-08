import {
  embed,
  recallRoutes,
  type AnswerResult,
  type AnswerSpec,
  type Cursor,
  type Engine,
  type Op,
  type Scalar,
  type WalkState,
} from '@ferrata/core';
import { Budget, BudgetExceeded } from './budget';
import type { LlmClient } from './llm';
import { cursorTools, OPS } from './tools';

export interface AgentResult {
  outcome: 'answered' | 'gave_up' | 'step_cap' | 'error';
  answer?: AnswerResult;
  state: WalkState;
  calls: number;
  tokensIn: number;
  tokensOut: number;
  usd: number;
  ms: number;
  error?: string;
}

export const SYSTEM_PROMPT = `You explore a graph database one step at a time with the tools provided. You never write queries.

Every turn you see the goal, the steps taken so far, the current walk and the result of your last step. Call exactly one tool.

How a walk goes: find a node by name, or start from a label. Then focus on a node, hop along a relationship, and filter by properties, using only values the menus show. A refused step explains why and offers real alternatives; take one. Use look to see the current position again, and back to undo a step.

When the walk holds exactly what the question asks about, call answer and say what to return: a count, a list of names, or other properties. Variables are named in the walk, for example e1. Always finish with answer. Never reply with plain text.`;

const MAX_RESULT_CHARS = 6500;
const MAX_TOKENS = 800;

type Json = Record<string, unknown>;

const isObj = (x: unknown): x is Json => typeof x === 'object' && x !== null && !Array.isArray(x);
const isScalar = (x: unknown): x is Scalar => ['string', 'number', 'boolean'].includes(typeof x);
const opt = (x: unknown, t: string) => x === undefined || typeof x === t;
const AGGS = ['count', 'collect', 'min', 'max', 'sum', 'avg'];
const isInt = (x: unknown): x is number => typeof x === 'number' && Number.isInteger(x);

const badArgs = (tool: string, why: string) => ({
  ok: false as const,
  refusal: { code: 'bad_args', message: `${tool}: ${why}`, suggestions: [] as unknown[] },
});

const short = (x: unknown, n = 90) => {
  const s = JSON.stringify(x) ?? '';
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
};

/** What the model sees of the walk so far: numbered steps, the compiled query, the frontier size. */
export function renderState(state: WalkState): string {
  const lines = state.steps.map(
    (s) => `${s.i}. ${s.op} ${short(s.args)} -> ${s.ok ? 'ok' : `refused (${s.refusal ?? 'refused'})`}${s.frontier != null && s.ok ? `, ${s.frontier} nodes` : ''}`,
  );
  return [
    'Steps so far:',
    lines.length ? lines.join('\n') : '(none)',
    `Current query:\n${state.cypher ? (state.cypher.length > 1500 ? state.cypher.slice(0, 1499) + '�' : state.cypher) : '(no walk yet)'}`,
    `Frontier: ${state.frontier ?? 'n/a'}`,
  ].join('\n');
}

/** Checks the shape of a call and returns plain arguments, or a bad_args refusal. */
function parseArgs(name: string, raw: string): { args: Json } | { refusal: ReturnType<typeof badArgs> } {
  let parsed: unknown;
  try {
    parsed = raw && raw.trim() ? JSON.parse(raw) : {};
  } catch {
    return { refusal: badArgs(name, 'arguments are not valid JSON') };
  }
  if (!isObj(parsed)) return { refusal: badArgs(name, 'arguments must be a JSON object') };
  const v: Json = parsed;
  const need = (k: string, ok: (x: unknown) => boolean, what: string) =>
    ok(v[k]) ? null : { refusal: badArgs(name, `"${k}" must be ${what}`) };
  const optStr = (k: string) => (v[k] === undefined || typeof v[k] === 'string' ? null : { refusal: badArgs(name, `"${k}" must be a string`) });
  const checks: Record<string, () => { refusal: ReturnType<typeof badArgs> } | null> = {
    find: () => need('text', (x) => typeof x === 'string' && x.length > 0, 'a non-empty string') ?? optStr('label'),
    start: () => need('label', (x) => typeof x === 'string' && x.length > 0, 'a non-empty string'),
    focus: () => need('nodeId', isInt, 'an integer'),
    look: () => null,
    back: () => null,
    routes: () => null,
    filter: filterCheck,
    filter_rel: filterCheck,
    hop: () => need('type', (x) => typeof x === 'string' && x.length > 0, 'a non-empty string') ?? need('dir', (x) => x === 'out' || x === 'in', '"out" or "in"') ?? optStr('label'),
    connect: () => need('from', isInt, 'an integer') ?? need('to', isInt, 'an integer'),
    answer: () =>
      need('return', (x) => Array.isArray(x) && x.length > 0 && x.every((i) => isObj(i) && typeof i.v === 'string' && opt(i.key, 'string') && opt(i.as, 'string') && opt(i.distinct, 'boolean') && (i.agg === undefined || AGGS.includes(i.agg as string))), 'a non-empty list of {v, key?, agg?, distinct?, as?}') ??
      need('distinct', (x) => opt(x, 'boolean'), 'a boolean') ??
      need('limit', (x) => x === undefined || (isInt(x) && x > 0), 'a positive integer') ??
      need('orderBy', (x) => x === undefined || (Array.isArray(x) && x.every((i) => isObj(i) && isInt(i.item) && opt(i.desc, 'boolean'))), 'a list of {item, desc?}'),
  };
  function filterCheck() {
    const bad = need('key', (x) => typeof x === 'string' && x.length > 0, 'a non-empty string') ?? need('op', (x) => typeof x === 'string' && OPS.includes(x), `one of ${OPS.join(', ')}`);
    if (bad) return bad;
    const nullary = v.op === 'IS NULL' || v.op === 'IS NOT NULL';
    if (nullary) return null;
    return need('value', (x) => isScalar(x) || (Array.isArray(x) && x.length > 0 && x.every(isScalar)), 'a string, number, boolean or list of them');
  }
  const check = Object.hasOwn(checks, name) ? checks[name] : undefined;
  if (!check) return { refusal: badArgs(name, 'unknown tool') };
  const bad = check();
  return bad ?? { args: v };
}

export async function runFerrata(o: {
  cursor: Cursor;
  llm: LlmClient;
  goal: string;
  maxSteps?: number;
  routes?: boolean;
  /** Needed for the routes tool; without it routes are not offered. */
  engine?: Engine;
  budget?: Budget;
  signal?: AbortSignal;
}): Promise<AgentResult> {
  const t0 = Date.now();
  const maxSteps = o.maxSteps ?? 20;
  const useRoutes = !!o.routes && !!o.engine;
  const tools = cursorTools({ routes: useRoutes });
  const budget = o.budget;
  let calls = 0;
  let tokensIn = 0;
  let tokensOut = 0;
  let usd = 0;
  let last = 'Nothing yet. Make your first step.';

  const done = (outcome: AgentResult['outcome'], extra: Partial<AgentResult> = {}): AgentResult => ({
    outcome,
    state: safeState(o.cursor, o.goal),
    calls,
    tokensIn,
    tokensOut,
    usd,
    ms: Date.now() - t0,
    ...extra,
  });

  try {
  while (calls < maxSteps) {
    const state = o.cursor.state();
    const messages = [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: `Goal: ${o.goal}\n\n${renderState(state)}\n\nLast result:\n${last}` },
    ];
    let turn;
    try {
      // Before paying: refuse if the worst case of this call would pass the cap.
      budget?.assertAvailable(o.llm.model, { in: Math.ceil(JSON.stringify(messages).length / 4), out: MAX_TOKENS });
      turn = await o.llm.chat(messages, tools, { maxTokens: MAX_TOKENS, signal: o.signal });
    } catch (e) {
      return done('error', { error: e instanceof Error ? e.message : String(e) });
    }
    calls++;
    tokensIn += turn.usage.in;
    tokensOut += turn.usage.out;
    if (budget) {
      try {
        usd += budget.charge(o.llm.model, turn.usage);
      } catch (e) {
        if (e instanceof BudgetExceeded) {
          usd += e.cost;
          return done('error', { error: e.message });
        }
        throw e;
      }
    }

    const call = turn.toolCalls[0];
    if (!call) {
      if (!turn.content?.trim()) return done('gave_up');
      last = 'You replied with text. Reply with a tool call only; finish with answer.';
      continue;
    }

    const parsed = parseArgs(call.name, call.arguments);
    let out: unknown;
    if ('refusal' in parsed) {
      out = parsed.refusal;
    } else {
      const a = parsed.args;
      const c = o.cursor;
      switch (call.name) {
        case 'find': out = await c.find(a.text as string, a.label as string | undefined); break;
        case 'start': out = await c.start(a.label as string); break;
        case 'focus': out = await c.focus(a.nodeId as number); break;
        case 'look': out = await c.look(); break;
        case 'filter': out = await c.filter(a.key as string, a.op as Op, a.value as Scalar | Scalar[] | undefined); break;
        case 'filter_rel': out = await c.filterRel(a.key as string, a.op as Op, a.value as Scalar | Scalar[] | undefined); break;
        case 'hop': out = await c.hop(a.type as string, a.dir as 'out' | 'in', a.label as string | undefined); break;
        case 'back': out = await c.back(); break;
        case 'connect': out = await c.connect(a.from as number, a.to as number, a.maxHops === undefined ? undefined : { maxHops: a.maxHops as number }); break;
        case 'routes':
          out = useRoutes
            ? { routes: (await recallRoutes(o.engine!, await embed(o.goal), 3, 1)).map((r) => ({ template: r.template, goal: r.goal, steps: r.steps })) }
            : badArgs('routes', 'not available');
          break;
        case 'answer': {
          const r = await c.answer(a as unknown as AnswerSpec);
          if (r.ok) return done('answered', { answer: r.result });
          out = r;
          break;
        }
      }
    }

    let text = JSON.stringify(out) ?? 'null';
    if (text.length > MAX_RESULT_CHARS) text = text.slice(0, MAX_RESULT_CHARS) + '…(truncated)';
    if (turn.toolCalls.length > 1) text += `\n(${turn.toolCalls.length - 1} more tool call(s) in that reply were ignored; one step per turn.)`;
    last = `${call.name}: ${text}`;
  }
  return done('step_cap');
  } catch (e) {
    return done('error', { error: e instanceof Error ? e.message : String(e) });
  }
}

function safeState(c: Cursor, goal: string): WalkState {
  try {
    return c.state();
  } catch {
    return { goal, steps: [], pattern: null, cypher: null, frontier: null };
  }
}
