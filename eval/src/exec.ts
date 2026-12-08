import type { Engine, QueryResult } from '@ferrata/core';
import { collectNodeIds, normalizeValue, unresolvedEndpoints } from './score';

export interface NormalizedResult {
  columns: string[];
  rows: unknown[][];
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

/** Runs one candidate (or gold) query and normalizes its rows. Throws the engine's error. */
export async function runQuery(eng: Engine, cypher: string, params?: Record<string, unknown>): Promise<NormalizedResult> {
  return normalizeResult(eng, await eng.query(cypher, params));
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
