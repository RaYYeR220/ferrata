import { executeQuery, type Engine, type Paged, type PagingOptions, type QueryResult } from '@ferrata/core';
import { collectNodeIds, normalizeValue, unresolvedEndpoints } from './score';

export interface NormalizedResult {
  columns: string[];
  rows: unknown[][];
  /**
   * The query's result was over Relate's 256 MB single-value limit and was read in pages (core's
   * `executeQuery`, the same fallback the cursor's answers use); `cypher` is then the statement whose rows these
   * are (the query itself, or for an ordered result its WITH form).
   */
  paged?: Paged & { cypher: string };
}

/**
 * Normalizes a store result for scoring: rows become value arrays in column order, nodes their node_id,
 * relationships [type, startNodeId, endNodeId] (endpoints missing from the result are looked up by elementId).
 * Gold parity (scripts/parity.ts) and every eval method go through this one function.
 */
export async function normalizeResult(eng: Engine, r: { columns: string[]; rows: QueryResult['rows'] | unknown[][] }): Promise<NormalizedResult> {
  const rows = r.rows.map((row) => (Array.isArray(row) ? row : r.columns.map((c) => (row as Record<string, unknown>)[c])));
  const ids = collectNodeIds(rows);
  const missing = unresolvedEndpoints(rows, ids);
  if (missing.length) {
    const l = await eng.query('MATCH (n) WHERE elementId(n) IN $ids RETURN elementId(n) AS eid, n.node_id AS nid', { ids: missing });
    for (const x of l.rows as unknown as Record<string, unknown>[]) ids.set(x.eid as string, x.nid);
  }
  return { columns: r.columns, rows: rows.map((row) => row.map((v) => normalizeValue(v, ids))) };
}

/**
 * Runs one candidate (or gold) query and normalizes its rows. Every method's candidate is executed here, with
 * core's `executeQuery`: the statement as written, and only when its result is over Relate's 256 MB value limit,
 * the same rows in pages (at most 250,000 rows, within 180 s). Throws the engine's error, or `too_costly: ...`
 * when the result cannot be read in pages.
 */
export async function runQuery(eng: Engine, cypher: string, params?: Record<string, unknown>, o?: PagingOptions): Promise<NormalizedResult> {
  const r = await executeQuery(eng, cypher, params ?? {}, o);
  if (!r.ok) throw new Error(`too_costly: the result is over the engine's 256 MB value limit and ${r.reason}`);
  const out = await normalizeResult(eng, { columns: r.columns, rows: r.rows });
  return r.paged ? { ...out, paged: { ...r.paged, cypher: r.cypher } } : out;
}

export const isTimeout = (msg: string): boolean => /timeout|timed out|interrupted|cancel/i.test(msg);

export const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Memoizes every query by text + params; used for the grounding check's per-literal existence lookups. */
export function memoEngine(eng: Engine): Engine {
  const cache = new Map<string, Promise<QueryResult>>();
  return {
    ...eng,
    query(cypher, params) {
      const k = cypher + '\u0000' + JSON.stringify(params ?? {});
      let p = cache.get(k);
      if (!p) {
        p = eng.query(cypher, params);
        p.catch(() => cache.delete(k));
        cache.set(k, p);
      }
      return p;
    },
  };
}
