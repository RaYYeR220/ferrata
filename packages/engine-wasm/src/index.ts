// The browser engine: Relate WASM in a dedicated Worker, loaded from the seed slice.
// The page thread only posts messages; a per-query watchdog replaces a worker that overruns,
// since Relate WASM has no statement timeout.
import type { Engine, QueryResult, Row } from '@ferrata/core';
import type { BootInfo, FromWorker, ToWorker } from './worker';

export type { BootInfo, FromWorker, ToWorker } from './worker';
export * from './seed';
export * from './guard';

export const QUERY_TIMEOUT_MS = 15_000;

/** The slice of the Worker API the engine uses (tests pass a fake). */
export interface WorkerLike {
  postMessage(m: ToWorker): void;
  terminate(): void;
  onmessage: ((ev: { data: FromWorker }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}

export interface OpenWasmOptions {
  /** The seed directory (holding manifest.json) or the manifest URL, relative to the page. */
  seedUrl: string;
  /** Rows (nodes + relationships) loaded so far, and the total. Called again when a worker is replaced. */
  onProgress?: (loaded: number, total: number) => void;
  /** relate_bg.wasm, when a bundler moves it away from relate.js. */
  wasmUrl?: string;
  /** Per-query watchdog. Default 15 s. */
  timeoutMs?: number;
  spawn?: () => WorkerLike;
}

export interface WasmEngine extends Engine {
  readonly kind: 'wasm';
  /** What the current worker loaded. */
  readonly info: BootInfo;
}

/** A query that overran the watchdog. The worker was terminated and a fresh one is loading the seed. */
export class QueryTimeoutError extends Error {
  readonly code = 'timeout';
  constructor(ms: number) {
    super(`query timed out after ${Math.round(ms / 100) / 10} s; the browser engine was restarted`);
    this.name = 'QueryTimeoutError';
  }
}

// The page's Worker. Declared here so the package type-checks without the DOM lib; written as
// `new Worker(new URL(...), {type: 'module'})` because that is the form bundlers (Vite) follow.
declare const Worker: new (url: URL, opts: { type: 'module' }) => WorkerLike;
const defaultSpawn = (): WorkerLike => new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });

const absolute = (u: string) => new URL(u, (globalThis as { location?: { href: string } }).location?.href ?? 'file:///').href;

interface Pending {
  id: number;
  worker: WorkerLike;
  resolve: (m: Extract<FromWorker, { type: 'result' }>) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Starts the worker, loads the seed and resolves once the store is built. Queries run one at a time; one that
 * runs past `timeoutMs` rejects with QueryTimeoutError and the worker is replaced (the next query waits for
 * the new one). A WASM trap replaces the worker the same way.
 */
export async function openWasm(o: OpenWasmOptions): Promise<WasmEngine> {
  const timeoutMs = o.timeoutMs ?? QUERY_TIMEOUT_MS;
  const spawn = o.spawn ?? defaultSpawn;
  const open: ToWorker = { type: 'open', seedUrl: absolute(o.seedUrl), ...(o.wasmUrl ? { wasmUrl: absolute(o.wasmUrl) } : {}) };

  let worker: WorkerLike | null = null;
  let info: BootInfo | null = null;
  let pending: Pending | null = null;
  let nextId = 1;
  let closed = false;

  const failPending = (w: WorkerLike, e: Error) => {
    if (!pending || pending.worker !== w) return;
    clearTimeout(pending.timer);
    const p = pending;
    pending = null;
    p.reject(e);
  };

  const boot = (): Promise<BootInfo> =>
    new Promise<BootInfo>((resolve, reject) => {
      const w = spawn();
      worker = w;
      let booted = false;
      w.onmessage = (ev) => {
        const m = ev.data;
        if (m.type === 'progress') o.onProgress?.(m.loaded, m.total);
        else if (m.type === 'ready') {
          booted = true;
          info = m.info;
          resolve(m.info);
        } else if (m.type === 'failed') {
          w.terminate();
          reject(new Error(`the browser engine could not load the seed: ${m.error}`));
        } else if (m.type === 'result' || m.type === 'error') {
          if (!pending || pending.worker !== w || pending.id !== m.id) return;
          clearTimeout(pending.timer);
          const p = pending;
          pending = null;
          if (m.type === 'result') p.resolve(m);
          else {
            p.reject(new Error(m.error));
            if (m.trap) restart();
          }
        }
      };
      w.onerror = (ev) => {
        const msg = (ev as { message?: string })?.message ?? 'worker error';
        if (!booted) {
          w.terminate();
          reject(new Error(`the browser engine failed to start: ${msg}`));
          return;
        }
        failPending(w, new Error(`the browser engine crashed: ${msg}`));
        restart();
      };
      w.postMessage(open);
    });

  let ready = boot();
  const restart = () => {
    if (closed) return;
    worker?.terminate();
    ready = boot();
    ready.catch(() => undefined); // surfaced to the next query
  };

  await ready;

  let queue: Promise<unknown> = Promise.resolve();
  const send = (cypher: string, params: Record<string, unknown> | undefined, profile: boolean) => {
    const run = async () => {
      if (closed) throw new Error('the browser engine is closed');
      await ready;
      return new Promise<Extract<FromWorker, { type: 'result' }>>((resolve, reject) => {
        const w = worker!;
        const id = nextId++;
        const timer = setTimeout(() => {
          if (pending?.id !== id) return;
          pending = null;
          restart();
          reject(new QueryTimeoutError(timeoutMs));
        }, timeoutMs);
        pending = { id, worker: w, resolve, reject, timer };
        w.postMessage({ type: 'query', id, cypher, ...(params ? { params } : {}), ...(profile ? { profile } : {}) });
      });
    };
    const p = queue.then(run, run);
    queue = p.catch(() => undefined);
    return p;
  };

  return {
    kind: 'wasm',
    readOnly: true,
    get info() {
      return info!;
    },
    async query(cypher, params): Promise<QueryResult> {
      const r = await send(cypher, params, false);
      return { columns: r.columns, rows: r.rows };
    },
    async profile(cypher, params): Promise<{ rows: Row[]; dbHits: number; ms: number }> {
      const r = await send(cypher, params, true);
      return { rows: r.rows, dbHits: r.dbHits ?? 0, ms: r.ms ?? 0 };
    },
    async close() {
      closed = true;
      if (pending) failPending(pending.worker, new Error('the browser engine is closed'));
      worker?.terminate();
    },
  };
}
