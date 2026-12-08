import { createHash } from 'node:crypto';
import { DIGEST_THRESHOLD, type GoldEntry } from './types';

export type { GoldEntry } from './types';

type IdMap = ReadonlyMap<string, unknown>;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Neo4j (`startNodeElementId`) and Relate (`startElementId`) name relationship endpoints differently. */
function relEnds(o: Record<string, unknown>): [unknown, unknown] | null {
  if (typeof o.type !== 'string') return null;
  if ('startNodeElementId' in o) return [o.startNodeElementId, o.endNodeElementId];
  if ('startElementId' in o) return [o.startElementId, o.endElementId];
  return null;
}

/** Collect elementId -> node_id for every node found anywhere in `v`. */
export function collectNodeIds(v: unknown, into: Map<string, unknown> = new Map()): Map<string, unknown> {
  if (Array.isArray(v)) for (const x of v) collectNodeIds(x, into);
  else if (isObj(v)) {
    if (typeof v.elementId === 'string' && Array.isArray(v.labels) && isObj(v.properties)) {
      into.set(v.elementId, v.properties.node_id ?? v.elementId);
    } else for (const x of Object.values(v)) collectNodeIds(x, into);
  }
  return into;
}

/** Relationship endpoint elementIds that no node in `v` resolves (callers can look these up). */
export function unresolvedEndpoints(v: unknown, known: IdMap = collectNodeIds(v)): string[] {
  const out = new Set<string>();
  const walk = (x: unknown): void => {
    if (Array.isArray(x)) x.forEach(walk);
    else if (isObj(x)) {
      const ends = relEnds(x);
      if (ends) {
        for (const e of ends) if (typeof e === 'string' && !known.has(e)) out.add(e);
      } else if (!(typeof x.elementId === 'string' && Array.isArray(x.labels))) {
        Object.values(x).forEach(walk);
      }
    }
  };
  walk(v);
  return [...out];
}

/**
 * Canonical form of a result value: node -> properties.node_id, relationship -> [type, startNodeId, endNodeId],
 * paths/lists -> arrays, floats rounded to 6 dp, bigint -> number, undefined -> null.
 * `ids` maps elementId -> node_id for relationship endpoints that are not themselves in the value.
 */
export function normalizeValue(v: unknown, ids?: IdMap): unknown {
  const known = ids ?? collectNodeIds(v);
  const walk = (x: unknown): unknown => {
    if (x === null || x === undefined) return null;
    if (typeof x === 'bigint') return Number(x);
    if (typeof x === 'number') return Number.isInteger(x) ? x : Math.round(x * 1e6) / 1e6;
    if (Array.isArray(x)) return x.map(walk);
    if (isObj(x)) {
      if (typeof x.elementId === 'string' && Array.isArray(x.labels) && isObj(x.properties)) {
        return walk(x.properties.node_id ?? x.elementId);
      }
      const ends = relEnds(x);
      if (ends) return [x.type, ...ends.map((e) => walk(known.get(e as string) ?? e))];
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(x).sort()) out[k] = walk(x[k]);
      return out;
    }
    return x;
  };
  return walk(v);
}

const key = (v: unknown): string => JSON.stringify(v);

/** One row as a sorted tuple (column order and names are ignored). */
function rowKey(row: unknown, ids: IdMap): string {
  const vals = Array.isArray(row) ? row : isObj(row) ? Object.values(row) : [row];
  return key(vals.map((x) => key(normalizeValue(x, ids))).sort());
}

function rowKeys(rows: unknown[][], ids?: IdMap): string[] {
  const known = ids ?? collectNodeIds(rows);
  return rows.map((r) => rowKey(r, known));
}

const sameSequence = (a: string[], b: string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

function counts(keys: string[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const k of keys) m.set(k, (m.get(k) ?? 0) + 1);
  return m;
}

const sameMultiset = (a: string[], b: string[]): boolean => {
  if (a.length !== b.length) return false;
  const c = counts(a);
  for (const k of b) {
    const n = c.get(k);
    if (!n) return false;
    c.set(k, n - 1);
  }
  return true;
};

/** `sub` is a sub-multiset of `sup`. */
function subMultiset(sub: string[], sup: string[]): boolean {
  const c = counts(sup);
  for (const k of sub) {
    const n = c.get(k);
    if (!n) return false;
    c.set(k, n - 1);
  }
  return true;
}

/** Blank out string literals and comments (same length, so indexes stay valid) so keywords inside them are ignored. */
export function maskLiterals(cypher: string): string {
  const blank = (s: string) => ' '.repeat(s.length);
  return cypher
    .replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`[^`]*`/g, blank)
    .replace(/\/\/[^\n]*/g, blank);
}

export function hasOrderBy(cypher: string): boolean {
  return /\bORDER\s+BY\b/i.test(maskLiterals(cypher));
}

/** The `LIMIT n` of the final RETURN clause (index into the original text), or null. */
export function finalLimit(cypher: string): { index: number; text: string } | null {
  const masked = maskLiterals(cypher);
  const ret = [...masked.matchAll(/\bRETURN\b/gi)].pop();
  if (!ret || ret.index === undefined) return null;
  const m = /\bLIMIT\s+\d+/i.exec(masked.slice(ret.index));
  return m ? { index: ret.index + m.index, text: m[0] } : null;
}

export function hasLimit(cypher: string): boolean {
  return finalLimit(cypher) !== null;
}

export type ScoreResult = {
  correct: boolean;
  reason: 'match' | 'mismatch' | 'no_candidate' | 'excluded' | 'unverifiable' | 'match_tie_order';
};

const sha = (keys: string[]): string => createHash('sha256').update(keys.join('\n')).digest('hex');

/** Replace a very large gold answer by its row count and hashes (exact match stays exact, the file stays small). */
export function compactEntry(g: GoldEntry): GoldEntry {
  if (g.rows.length <= DIGEST_THRESHOLD) return g;
  const keys = rowKeys(g.rows);
  return { ...g, rows: [], rowCount: keys.length, rowsDigest: { sorted: sha([...keys].sort()), ordered: sha(keys) } };
}

/**
 * Execution-match scoring. `cand.rows` must already be normalized the same way as the gold
 * (nodes -> node_id, relationship endpoints resolved to node_ids, see src/exec.ts `normalizeResult()`),
 * otherwise store-specific elementIds leak into the comparison.
 * ORDER BY: exact row order is 'match'. Any reordering of the same rows (the same row multiset in another order,
 * whether from ties at equal sort keys or not) is correct with reason 'match_tie_order'; summaries count it
 * separately. Different rows at a LIMIT cut-off stay 'mismatch'.
 * LIMIT-without-ORDER-BY questions whose unlimited pool was truncated are 'unverifiable' (neither correct nor wrong).
 */
export function score(
  gold: GoldEntry,
  cand: { columns: string[]; rows: unknown[][] } | null,
  goldCypher: string,
): ScoreResult {
  if (gold.status !== 'ok') return { correct: false, reason: 'excluded' };
  if (!cand) return { correct: false, reason: 'no_candidate' };
  const c = rowKeys(cand.rows);
  const order = hasOrderBy(goldCypher);
  const limit = hasLimit(goldCypher);
  const d = gold.rowsDigest;
  const count = gold.rowCount ?? gold.rows.length;
  let ok: boolean;
  let tie = false;
  if (limit && !order && gold.rowsNoLimitTruncated) return { correct: false, reason: 'unverifiable' };
  if (limit && !order && gold.rowsNoLimit) {
    ok = c.length === count && subMultiset(c, rowKeys(gold.rowsNoLimit));
  } else if (d) {
    const sortedOk = c.length === count && sha([...c].sort()) === d.sorted;
    ok = order ? c.length === count && sha(c) === d.ordered : sortedOk;
    if (order && !ok && sortedOk) (ok = true), (tie = true);
  } else {
    const g = rowKeys(gold.rows);
    ok = order ? sameSequence(c, g) : sameMultiset(c, g);
    if (order && !ok && sameMultiset(c, g)) (ok = true), (tie = true);
  }
  return { correct: ok, reason: ok ? (tie ? 'match_tie_order' : 'match') : 'mismatch' };
}
