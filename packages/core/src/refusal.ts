import type { Scalar } from './pattern';

export type RefusalCode =
  | 'unknown_label'
  | 'unknown_rel'
  | 'wrong_direction'
  | 'unknown_key'
  | 'unknown_value'
  | 'empty_frontier'
  | 'no_walk'
  | 'not_in_frontier'
  | 'bad_answer'
  | 'bad_args'
  /** The engine could not finish the step's query (statement timeout, or one value over its memory limit); nothing changed. */
  | 'too_costly';

/** A step the cursor will not take, with a fix-it message and real alternatives. */
export interface Refusal {
  code: RefusalCode;
  message: string;
  suggestions: unknown[];
}

export interface Refused {
  ok: false;
  refusal: Refusal;
}

/** A real value suggested in place of a refused one; `count` is how many frontier nodes (or edges) hold it. */
export interface ValueSuggestion {
  key: string;
  value: Scalar;
  count: number;
}

export function refuse(code: RefusalCode, message: string, suggestions: unknown[] = []): Refused {
  return { ok: false, refusal: { code, message, suggestions } };
}

/** A value as the agent would write it in a call: strings single-quoted. */
export function show(v: unknown): string {
  if (typeof v === 'string') return `'${v.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
  if (Array.isArray(v)) return `[${v.map(show).join(', ')}]`;
  return String(v);
}

/** `'BVI' (5), 'SAM' (3)` */
export function listValues(xs: { value: Scalar; count: number }[], max = 5): string {
  return xs
    .slice(0, max)
    .map((x) => `${show(x.value)} (${x.count})`)
    .join(', ');
}

const norm = (v: unknown) => String(v).trim().toLowerCase();

/**
 * Real values closest to `input`: equal ignoring case and surrounding spaces first, then substring
 * either way. Within a tier the caller's order (count desc) is kept.
 */
export function nearValues<T extends { value: Scalar }>(input: Scalar, candidates: T[]): T[] {
  const x = norm(input);
  if (!x) return [];
  const exact = candidates.filter((c) => norm(c.value) === x);
  const sub = candidates.filter((c) => {
    if (exact.includes(c)) return false;
    const y = norm(c.value);
    return (x.length >= 2 && y.includes(x)) || (y.length >= 3 && x.includes(y));
  });
  return [...exact, ...sub];
}

function levenshtein(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cur = row[j]!;
      row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
  }
  return row[b.length]!;
}

/** Names (labels, types, keys) ordered by closeness to `input`: case-insensitive equal, substring, then edit distance. */
export function nearNames(input: string, names: string[]): string[] {
  const x = String(input).trim().toLowerCase();
  const score = (n: string) => {
    const y = n.toLowerCase();
    if (y === x) return 0;
    if (x && (y.includes(x) || x.includes(y))) return 1;
    return 2 + levenshtein(x, y);
  };
  return names
    .map((n, i) => ({ n, i, s: score(n) }))
    .sort((a, b) => a.s - b.s || a.i - b.i)
    .map((o) => o.n);
}
