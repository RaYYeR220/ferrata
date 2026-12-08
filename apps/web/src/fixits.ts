// A refusal's suggestions, read as fix-its. Core's suggestions are `unknown[]`: real values ({key, value, count}),
// hops ({type, dir, label, nodes}), labels ({label, count}), frontier samples ({nodeId, name, degree}), keys
// ({key, kind, fill}), or plain strings (variable names, keys: bad_answer). Anything unreadable is skipped, never
// rendered as an option and never allowed to throw.
import type { Refusal, Scalar } from '@ferrata/core';
import { clip, n0, showValue } from './format';

export interface Fixit {
  /** 'step': clicking runs `step`; 'quiet': shown, not clickable. */
  kind: 'step' | 'quiet';
  text: string;
  /** data-value for tests and styling: the value, type, label or node id the fix-it names. */
  value: string;
  count?: number;
  step?: [op: string, args: Record<string, unknown>];
}

const MAX = 8;
const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isScalar = (x: unknown): x is Scalar => typeof x === 'string' || typeof x === 'number' || typeof x === 'boolean';
const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : undefined);

/** `op` is the refused step's op: a value suggestion re-runs the same kind of filter. */
export function fixitsOf(r: Refusal, op: string): Fixit[] {
  const fn = op === 'filterRel' ? 'filterRel' : 'filter';
  const out: Fixit[] = [];
  for (const s of Array.isArray(r.suggestions) ? r.suggestions : []) {
    if (out.length >= MAX) break;
    if (isScalar(s)) {
      out.push({ kind: 'quiet', text: String(s), value: String(s) });
      continue;
    }
    if (!isObj(s)) continue;
    if ('value' in s && typeof s.key === 'string' && isScalar(s.value)) {
      out.push({
        kind: 'step',
        text: `${s.key} = ${showValue(s.value)}`,
        value: String(s.value),
        count: num(s.count),
        step: [fn, { key: s.key, op: '=', value: s.value }],
      });
    } else if (typeof s.type === 'string' && (s.dir === 'in' || s.dir === 'out')) {
      const label = typeof s.label === 'string' ? s.label : undefined;
      out.push({
        kind: 'step',
        text: `${s.dir === 'in' ? '←' : '→'} ${s.type}${label ? ` ${label}` : ''}`,
        value: s.type,
        count: num(s.nodes),
        step: ['hop', { type: s.type, dir: s.dir, ...(label ? { label } : {}) }],
      });
    } else if (typeof s.nodeId === 'number' && Number.isSafeInteger(s.nodeId)) {
      const name = typeof s.name === 'string' && s.name ? clip(s.name, 40) : `node ${s.nodeId}`;
      out.push({ kind: 'step', text: `focus ${name}`, value: String(s.nodeId), count: num(s.degree), step: ['focus', { nodeId: s.nodeId }] });
    } else if (typeof s.label === 'string' && 'count' in s) {
      out.push({ kind: 'step', text: s.label, value: s.label, count: num(s.count), step: ['start', { label: s.label }] });
    } else if (typeof s.key === 'string') {
      out.push({ kind: 'quiet', text: s.key, value: s.key });
    }
  }
  return out;
}

/** "612" for a count chip. */
export const fixitCount = (f: Fixit) => (f.count === undefined ? null : n0(f.count));
