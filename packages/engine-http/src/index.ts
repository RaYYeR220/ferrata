// The local engine: the page talks to `ferrata ui`, which holds the full store natively.
// Only an engine transport; the server refuses write statements and binds to 127.0.0.1.
import type { Engine, QueryResult, Row, WalkRecord } from '@ferrata/core';

export interface HttpOptions {
  fetch?: typeof fetch;
  /** Per-request bound. Default 60 s (the server's own statement timeout is shorter). */
  timeoutMs?: number;
}

export interface UiMeta {
  mode: 'full' | 'slice';
  nodes: number;
  rels: number;
  record: boolean;
}

/** An error the server answered with; `status` is its HTTP status (403 for a refused write). */
export class HttpEngineError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'HttpEngineError';
  }
}

const trim = (u: string) => u.replace(/\/+$/, '');

async function call<T>(o: HttpOptions, url: string, init?: { method: string; body?: unknown }): Promise<T> {
  const f = o.fetch ?? fetch;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), o.timeoutMs ?? 60_000);
  try {
    const res = await f(url, {
      method: init?.method ?? 'GET',
      headers: init?.body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: ctl.signal,
    });
    const text = await res.text();
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      body = undefined;
    }
    if (!res.ok) {
      const msg = (body as { error?: string } | undefined)?.error ?? (text.slice(0, 200) || res.statusText);
      throw new HttpEngineError(res.status, msg);
    }
    return body as T;
  } catch (e) {
    if ((e as Error)?.name === 'AbortError') throw new Error(`request to ${url} timed out`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** An Engine over `POST {baseUrl}/query`. Read-only: the server refuses writes. */
export function openHttp(baseUrl: string, o: HttpOptions = {}): Engine {
  const base = trim(baseUrl);
  return {
    kind: 'http',
    readOnly: true,
    async query(cypher, params): Promise<QueryResult> {
      const r = await call<QueryResult>(o, `${base}/query`, { method: 'POST', body: { cypher, params: params ?? {} } });
      return { columns: r.columns, rows: r.rows };
    },
    async profile(cypher, params): Promise<{ rows: Row[]; dbHits: number; ms: number }> {
      const r = await call<{ rows: Row[]; dbHits: number; ms: number }>(o, `${base}/query`, {
        method: 'POST',
        body: { cypher, params: params ?? {}, profile: true },
      });
      return { rows: r.rows, dbHits: r.dbHits, ms: r.ms };
    },
    async close() {
      /* stateless */
    },
  };
}

/** What the server holds: the full store or the slice, and its size. */
export function fetchMeta(baseUrl: string, o: HttpOptions = {}): Promise<UiMeta> {
  return call<UiMeta>(o, `${trim(baseUrl)}/meta`);
}

/** Records a walk in the server's ledger (`ferrata ui --record` only). */
export function postWalk(
  baseUrl: string,
  walk: Omit<WalkRecord, 'method'> & { method?: WalkRecord['method'] },
  o: HttpOptions = {},
): Promise<{ walkId: string; routeId: string | null }> {
  return call(o, `${trim(baseUrl)}/ledger/walk`, { method: 'POST', body: walk });
}

/** Marks a recorded walk as confirmed (`ferrata ui --record` only). */
export function confirmWalkAt(baseUrl: string, walkId: string, o: HttpOptions = {}): Promise<{ walkId: string; confirmed: true }> {
  return call(o, `${trim(baseUrl)}/ledger/confirm/${encodeURIComponent(walkId)}`, { method: 'POST' });
}
