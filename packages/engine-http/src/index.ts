// The local engine: the page talks to `ferrata ui`, which holds the full store natively.
// Only an engine transport; the server refuses write statements, binds to 127.0.0.1 and wants its token.
import type { Engine, QueryResult, Row, WalkRecord } from '@ferrata/core';

/** The header `ferrata ui` checks on /query and /ledger/*. */
export const TOKEN_HEADER = 'x-ferrata-token';

export interface HttpOptions {
  fetch?: typeof fetch;
  /** Per-request bound. Default 60 s (the server's own statement timeout is shorter). */
  timeoutMs?: number;
  /** The server's token. Default: the `<meta name="ferrata-token">` the server put in the page. */
  token?: string;
}

export interface UiMeta {
  mode: 'full' | 'slice';
  nodes: number;
  rels: number;
  record: boolean;
  banner: string;
}

export type HttpErrorCode = 'http' | 'timeout' | 'network' | 'bad_response';

/**
 * A failed call. `code` says how: the server answered with an error (`http`, `status` is its status: 401 for a
 * missing token, 403 for a refused write), the request timed out, the server could not be reached, or it
 * answered with something that is not JSON.
 */
export class HttpEngineError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: HttpErrorCode = 'http',
  ) {
    super(message);
    this.name = 'HttpEngineError';
  }
}

const trim = (u: string) => u.replace(/\/+$/, '');

/** The token the server embedded in the page it served, if this runs in that page. */
function pageToken(): string | undefined {
  const doc = (globalThis as { document?: { querySelector(s: string): { getAttribute(n: string): string | null } | null } }).document;
  return doc?.querySelector('meta[name="ferrata-token"]')?.getAttribute('content') ?? undefined;
}

/** JSON for request bodies: bigints as numbers (strings past 2^53), so BigInt params do not throw. */
const toJson = (v: unknown) =>
  JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? (Number.isSafeInteger(Number(x)) ? Number(x) : x.toString()) : x));

async function call<T>(o: HttpOptions, url: string, init?: { method: string; body?: unknown }): Promise<T> {
  const f = o.fetch ?? fetch;
  const ms = o.timeoutMs ?? 60_000;
  const ctl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctl.abort();
  }, ms);
  const token = o.token ?? pageToken();
  const headers: Record<string, string> = {};
  if (init?.body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers[TOKEN_HEADER] = token;
  try {
    let res: Response;
    try {
      res = await f(url, {
        method: init?.method ?? 'GET',
        headers,
        body: init?.body !== undefined ? toJson(init.body) : undefined,
        signal: ctl.signal,
      });
    } catch (e) {
      if (timedOut) throw new HttpEngineError(0, `request to ${url} timed out after ${Math.round(ms / 1000)} s`, 'timeout');
      throw new HttpEngineError(0, `cannot reach ${url}: ${e instanceof Error ? e.message : String(e)}`, 'network');
    }
    let text: string;
    try {
      text = await res.text();
    } catch (e) {
      if (timedOut) throw new HttpEngineError(res.status, `response from ${url} timed out after ${Math.round(ms / 1000)} s`, 'timeout');
      throw new HttpEngineError(res.status, `reading the response from ${url} failed: ${e instanceof Error ? e.message : String(e)}`, 'network');
    }
    let body: unknown;
    let parsed = true;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      parsed = false;
    }
    if (!res.ok) {
      const msg = (parsed ? (body as { error?: string } | undefined)?.error : undefined) ?? (text.slice(0, 200) || res.statusText);
      throw new HttpEngineError(res.status, msg);
    }
    if (!parsed || body === undefined) {
      throw new HttpEngineError(res.status, `${url} answered ${res.status} with a body that is not JSON: ${JSON.stringify(text.slice(0, 80))}`, 'bad_response');
    }
    return body as T;
  } finally {
    clearTimeout(timer);
  }
}

function checkRows(url: string, r: unknown): { columns: string[]; rows: Row[] } {
  const x = r as { columns?: unknown; rows?: unknown };
  if (!Array.isArray(x?.rows)) throw new HttpEngineError(200, `${url} answered without rows`, 'bad_response');
  return { columns: Array.isArray(x.columns) ? (x.columns as string[]) : [], rows: x.rows as Row[] };
}

/** An Engine over `POST {baseUrl}/query`. Read-only: the server refuses writes. */
export function openHttp(baseUrl: string, o: HttpOptions = {}): Engine {
  const base = trim(baseUrl);
  const url = `${base}/query`;
  return {
    kind: 'http',
    readOnly: true,
    async query(cypher, params): Promise<QueryResult> {
      return checkRows(url, await call(o, url, { method: 'POST', body: { cypher, params: params ?? {} } }));
    },
    async profile(cypher, params): Promise<{ rows: Row[]; dbHits: number; ms: number }> {
      const r = await call<{ rows: Row[]; dbHits?: number; ms?: number }>(o, url, { method: 'POST', body: { cypher, params: params ?? {}, profile: true } });
      return { rows: checkRows(url, r).rows, dbHits: Number(r.dbHits ?? 0), ms: Number(r.ms ?? 0) };
    },
    async close() {
      /* stateless */
    },
  };
}

/** What the server holds: the full store or the slice, and its size. Needs no token. */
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
