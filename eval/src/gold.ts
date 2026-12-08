import { collectNodeIds, compactEntry, finalLimit, hasLimit, hasOrderBy, normalizeValue, unresolvedEndpoints } from './score';
import { NO_LIMIT_CAP, type GoldEntry, type Question } from './types';

export type { GoldEntry } from './types';

export interface FetchGoldOptions {
  url: string;
  db: string;
  user: string;
  pass: string;
  timeoutMs: 60000;
  /** Queries in flight at once. Default 3. */
  concurrency?: number;
  /** Called after each question finishes. */
  onEntry?: (e: GoldEntry, done: number, total: number) => void;
}

interface Resp {
  data?: { fields: string[]; values: unknown[][] };
  errors?: { code?: string; message: string }[];
}

class QueryTimeout extends Error {}

const RETRIES = 2;

async function post(o: FetchGoldOptions, statement: string, parameters?: Record<string, unknown>): Promise<Resp> {
  const endpoint = `${o.url.replace(/\/$/, '')}/db/${o.db}/query/v2`;
  const auth = Buffer.from(`${o.user}:${o.pass}`).toString('base64');
  for (let attempt = 0; ; attempt++) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), o.timeoutMs);
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Basic ${auth}` },
        body: JSON.stringify({ statement, parameters: parameters ?? {} }),
        signal: ac.signal,
      });
      if (res.status >= 500 && attempt < RETRIES) continue;
      return (await res.json()) as Resp;
    } catch (e) {
      if (ac.signal.aborted) throw new QueryTimeout(`no answer within ${o.timeoutMs} ms`);
      if (attempt >= RETRIES) throw e; // transient network error, retries exhausted
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Resolve relationship endpoint elementIds that are not part of the result to ICIJ node_ids. */
async function nodeIdMap(o: FetchGoldOptions, rows: unknown[][]): Promise<Map<string, unknown>> {
  const ids = collectNodeIds(rows);
  const missing = unresolvedEndpoints(rows, ids);
  for (let i = 0; i < missing.length; i += 500) {
    const r = await post(
      o,
      'MATCH (n) WHERE elementId(n) IN $ids RETURN elementId(n) AS eid, n.node_id AS nid',
      { ids: missing.slice(i, i + 500) },
    );
    if (r.errors?.length) throw new Error(`endpoint lookup failed: ${r.errors[0]!.message}`);
    for (const [eid, nid] of r.data?.values ?? []) ids.set(eid as string, nid);
  }
  return ids;
}

async function run(o: FetchGoldOptions, cypher: string): Promise<{ columns: string[]; rows: unknown[][] }> {
  const r = await post(o, cypher);
  if (r.errors?.length) {
    const e = r.errors[0]!;
    const err = new Error(e.message);
    if (/timeout|TransactionTimedOut/i.test(e.code ?? '')) throw new QueryTimeout(e.message);
    throw err;
  }
  const raw = r.data?.values ?? [];
  const ids = await nodeIdMap(o, raw);
  return { columns: r.data?.fields ?? [], rows: raw.map((row) => row.map((v) => normalizeValue(v, ids))) };
}

/** Swap the final `LIMIT n` for the cap, so the full candidate pool is known. Null when there is nothing to strip. */
export function stripLimit(cypher: string): string | null {
  const m = finalLimit(cypher);
  if (!m) return null;
  return `${cypher.slice(0, m.index)}LIMIT ${NO_LIMIT_CAP}${cypher.slice(m.index + m.text.length)}`;
}

async function fetchOne(o: FetchGoldOptions, q: Question): Promise<GoldEntry> {
  const t0 = performance.now();
  const base = { id: q.id, columns: [] as string[], rows: [] as unknown[][], fetchedAt: new Date().toISOString() };
  try {
    const { columns, rows } = await run(o, q.cypher);
    const entry: GoldEntry = { ...base, status: rows.length ? 'ok' : 'empty', columns, rows, ms: 0 };
    if (rows.length && hasLimit(q.cypher) && !hasOrderBy(q.cypher)) {
      const stripped = stripLimit(q.cypher);
      if (stripped) {
        try {
          entry.rowsNoLimit = (await run(o, stripped)).rows;
          if (entry.rowsNoLimit.length >= NO_LIMIT_CAP) entry.rowsNoLimitTruncated = true;
        } catch (e) {
          // the answer itself is fine; only the superset check is lost
          entry.rowsNoLimitTruncated = true;
          entry.rowsNoLimitError = e instanceof Error ? e.message : String(e);
        }
      }
    }
    entry.ms = Math.round(performance.now() - t0);
    return compactEntry(entry);
  } catch (e) {
    const ms = Math.round(performance.now() - t0);
    const error = e instanceof Error ? e.message : String(e);
    return { ...base, status: e instanceof QueryTimeout ? 'timeout' : 'error', ms, error };
  }
}

/** Execute each gold Cypher on the Neo4j demo server (Query API v2) and record normalized results. */
export async function fetchGold(qs: Question[], opts: FetchGoldOptions): Promise<GoldEntry[]> {
  const out: GoldEntry[] = new Array(qs.length);
  let next = 0;
  let done = 0;
  const worker = async () => {
    for (let i = next++; i < qs.length; i = next++) {
      out[i] = await fetchOne(opts, qs[i]!);
      opts.onEntry?.(out[i]!, ++done, qs.length);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, opts.concurrency ?? 3) }, worker));
  return out;
}
