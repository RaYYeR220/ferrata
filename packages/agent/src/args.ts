import { OPS } from './tools';

type Json = Record<string, unknown>;

export const AGGS = ['count', 'collect', 'min', 'max', 'sum', 'avg'] as const;

const isObj = (x: unknown): x is Json => typeof x === 'object' && x !== null && !Array.isArray(x);
const isInt = (x: unknown): x is number => typeof x === 'number' && Number.isInteger(x);
const isScalar = (x: unknown) => ['string', 'number', 'boolean'].includes(typeof x);
const isStr = (x: unknown): x is string => typeof x === 'string' && x.length > 0;
const opt = (x: unknown, t: string) => x === undefined || typeof x === t;

/** Names of the walking tools whose arguments checkArgs knows. */
export const WALK_TOOLS = ['find', 'start', 'focus', 'look', 'filter', 'hop', 'filter_rel', 'back', 'connect', 'answer', 'routes'] as const;

/**
 * Checks the shape of one tool call. Returns what is wrong, or null when the arguments are fine.
 * Unknown extra keys are ignored, so callers can add their own optional arguments.
 */
export function checkArgs(tool: string, a: Json): string | null {
  const must = (k: string, ok: boolean, what: string) => (ok ? null : `"${k}" must be ${what}`);
  const filter = () =>
    must('key', isStr(a.key), 'a non-empty string') ??
    must('op', typeof a.op === 'string' && OPS.includes(a.op), `one of ${OPS.join(', ')}`) ??
    (a.op === 'IS NULL' || a.op === 'IS NOT NULL'
      ? null
      : must('value', isScalar(a.value) || (Array.isArray(a.value) && a.value.length > 0 && a.value.every(isScalar)), 'a string, number, boolean or list of them'));
  switch (tool) {
    case 'find': return must('text', isStr(a.text), 'a non-empty string') ?? must('label', opt(a.label, 'string'), 'a string');
    case 'start': return must('label', isStr(a.label), 'a non-empty string');
    case 'focus': return must('nodeId', isInt(a.nodeId), 'an integer');
    case 'look': case 'back': case 'routes': return null;
    case 'filter': case 'filter_rel': return filter();
    case 'hop':
      return must('type', isStr(a.type), 'a non-empty string') ?? must('dir', a.dir === 'out' || a.dir === 'in', '"out" or "in"') ?? must('label', opt(a.label, 'string'), 'a string');
    case 'connect':
      return must('from', isInt(a.from), 'an integer') ?? must('to', isInt(a.to), 'an integer') ?? must('maxHops', a.maxHops === undefined || isInt(a.maxHops), 'an integer');
    case 'answer':
      return (
        must('return', Array.isArray(a.return) && a.return.length > 0 && a.return.every((i) => isObj(i) && typeof i.v === 'string' && opt(i.key, 'string') && opt(i.as, 'string') && opt(i.distinct, 'boolean') && (i.agg === undefined || (AGGS as readonly string[]).includes(i.agg as string))), 'a non-empty list of {v, key?, agg?, distinct?, as?}') ??
        must('distinct', opt(a.distinct, 'boolean'), 'a boolean') ??
        must('limit', a.limit === undefined || (isInt(a.limit) && a.limit > 0), 'a positive integer') ??
        must('orderBy', a.orderBy === undefined || (Array.isArray(a.orderBy) && a.orderBy.every((i) => isObj(i) && isInt(i.item) && opt(i.desc, 'boolean'))), 'a list of {item, desc?}')
      );
    default: return 'unknown tool';
  }
}

const size = (x: unknown): number => JSON.stringify(x, (_k, v) => (typeof v === 'bigint' ? Number(v) : v))?.length ?? 4;

export interface CappedAnswer<R> {
  rows: R[];
  rowCount: number;
  truncated?: true;
  note?: string;
}

/**
 * Keeps the first rows of an answer that fit a row count and a serialized-size budget.
 * Structural: the result stays valid JSON and says how many rows there really were.
 */
export function capAnswer<T extends { rows: unknown[] }>(result: T, o: { rows?: number; chars?: number } = {}): Omit<T, 'rows'> & CappedAnswer<T['rows'][number]> {
  const maxRows = o.rows ?? 50;
  const budget = o.chars ?? 20_000;
  const total = result.rows.length;
  const { rows: _all, ...rest } = result;
  let used = size({ ...rest, rows: [], rowCount: total, truncated: true, note: 'x'.repeat(100) });
  const kept: T['rows'] = [];
  for (const r of result.rows) {
    if (kept.length >= maxRows) break;
    const s = size(r) + 1;
    if (used + s > budget) break;
    used += s;
    kept.push(r);
  }
  const out = { ...rest, rows: kept, rowCount: total } as Omit<T, 'rows'> & CappedAnswer<T['rows'][number]>;
  if (kept.length < total) {
    out.truncated = true;
    out.note = `showing first ${kept.length} of ${total} rows; add a limit, an aggregate, or a filter`;
  }
  return out;
}

/** Shrinks a result's longest list field until the JSON fits; marks it. Last resort: unchanged. */
export function capLists(out: unknown, chars: number): unknown {
  if (!isObj(out) || size(out) <= chars) return out;
  const copy: Json = { ...out };
  for (let guard = 0; guard < 64 && size(copy) > chars; guard++) {
    const longest = Object.entries(copy).filter(([, v]) => Array.isArray(v) && v.length > 0).sort((x, y) => (y[1] as unknown[]).length - (x[1] as unknown[]).length)[0];
    if (!longest) break;
    const arr = longest[1] as unknown[];
    copy[longest[0]] = arr.slice(0, Math.floor(arr.length / 2));
    copy.truncated = true;
    copy.note = 'list shortened to fit; narrow the request';
  }
  return copy;
}
