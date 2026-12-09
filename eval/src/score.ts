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

/** Keys with duplicates removed, first occurrence kept (so an ordered result stays ordered). */
export function distinctKeys(keys: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const k of keys) if (!seen.has(k)) seen.add(k), out.push(k);
  return out;
}

/** Two duplicate-free key lists hold the same keys. */
const sameSet = (a: string[], b: string[]): boolean => {
  if (a.length !== b.length) return false;
  const s = new Set(b);
  return a.every((k) => s.has(k));
};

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
  const uniq = distinctKeys(keys);
  return {
    ...g,
    rows: [],
    rowCount: keys.length,
    distinctCount: uniq.length,
    rowsDigest: { sorted: sha([...keys].sort()), ordered: sha(keys), set: sha([...uniq].sort()), orderedSet: sha(uniq) },
  };
}

/** A gold-ok question whose answer cannot be checked: LIMIT without ORDER BY over a truncated unlimited pool. */
export function isUnverifiable(gold: GoldEntry, goldCypher: string): boolean {
  return gold.status === 'ok' && !!gold.rowsNoLimitTruncated && hasLimit(goldCypher) && !hasOrderBy(goldCypher);
}

/**
 * Execution-match scoring, with set semantics (ruling R1, eval/questions/SOURCE.md): duplicate rows are ignored on
 * both sides. `cand.rows` must already be normalized the same way as the gold
 * (nodes -> node_id, relationship endpoints resolved to node_ids, see src/exec.ts `normalizeResult()`),
 * otherwise store-specific elementIds leak into the comparison.
 * ORDER BY: both sides are de-duplicated keeping first occurrences; the exact sequence is 'match'. Any reordering of
 * the same distinct rows (from ties at equal sort keys or not) is correct with reason 'match_tie_order'; summaries
 * count it separately. Different rows at a LIMIT cut-off stay 'mismatch'.
 * LIMIT without ORDER BY: the candidate's distinct rows lie in the unlimited gold pool and are as many as the gold's
 * distinct rows. Questions whose unlimited pool was truncated are 'unverifiable' (neither correct nor wrong).
 */
export function score(
  gold: GoldEntry,
  cand: { columns: string[]; rows: unknown[][] } | null,
  goldCypher: string,
): ScoreResult {
  if (gold.status !== 'ok') return { correct: false, reason: 'excluded' };
  // Before the candidate: an unverifiable question is out of the denominator whether or not a query ran.
  if (isUnverifiable(gold, goldCypher)) return { correct: false, reason: 'unverifiable' };
  if (!cand) return { correct: false, reason: 'no_candidate' };
  const c = distinctKeys(rowKeys(cand.rows));
  const order = hasOrderBy(goldCypher);
  const limit = hasLimit(goldCypher);
  const d = gold.rowsDigest;
  let ok: boolean;
  let tie = false;
  if (limit && !order && gold.rowsNoLimit) {
    const pool = new Set(rowKeys(gold.rowsNoLimit));
    const want = d ? gold.distinctCount : distinctKeys(rowKeys(gold.rows)).length;
    if (want === undefined) throw new Error(`gold ${gold.id}: digest without a set digest (distinctCount); refresh the gold`);
    ok = c.length === want && c.every((k) => pool.has(k));
  } else if (d) {
    if (!d.set || !d.orderedSet || gold.distinctCount === undefined) {
      throw new Error(`gold ${gold.id}: digest without a set digest; refresh the gold (eval/scripts/set-digests.ts)`);
    }
    const setOk = c.length === gold.distinctCount && sha([...c].sort()) === d.set;
    ok = order ? c.length === gold.distinctCount && sha(c) === d.orderedSet : setOk;
    if (order && !ok && setOk) (ok = true), (tie = true);
  } else {
    const g = distinctKeys(rowKeys(gold.rows));
    ok = order ? sameSequence(c, g) : sameSet(c, g);
    if (order && !ok && sameSet(c, g)) (ok = true), (tie = true);
  }
  return { correct: ok, reason: ok ? (tie ? 'match_tie_order' : 'match') : 'mismatch' };
}
