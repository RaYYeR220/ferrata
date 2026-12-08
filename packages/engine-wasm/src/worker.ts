// The browser engine's worker: Relate WASM, the seed loaded into it, and the query loop.
// Runs as a dedicated Worker (index.ts spawns it); the same functions run under Node in tests.
import init, { RelateDb } from '@relate/relate-wasm';
import { isWasmTrap } from '@relate/relate-wasm/trap.js';
import { buildStore, type Engine, type QueryResult, type Row } from '@ferrata/core';
import { isWriteStatement } from './guard';
import { loadSeed, manifestUrl, parseSeedBytes, type SeedFile, type SeedManifest } from './seed';

interface Envelope {
  columns?: string[];
  rows?: Row[];
  error?: string | null;
  plan?: { root?: PlanNode } | null;
}
interface PlanNode {
  actual?: { db_hits?: number } | null;
  children?: PlanNode[];
}

function sumDbHits(n: PlanNode | undefined): number {
  if (!n) return 0;
  let s = n.actual?.db_hits ?? 0;
  for (const c of n.children ?? []) s += sumDbHits(c);
  return s;
}

function run(db: RelateDb, cypher: string, params?: Record<string, unknown>): Envelope {
  const env = JSON.parse(db.execute(cypher, params && Object.keys(params).length ? JSON.stringify(params) : null)) as Envelope;
  if (env.error) throw new Error(env.error);
  return env;
}

/**
 * An Engine over one RelateDb. Relate WASM has no read-only switch after a load, so a read-only engine
 * refuses write statements by their text (see guard.ts) and the store itself stays writable for the loader.
 */
export function relateEngine(db: RelateDb, readOnly: boolean): Engine {
  const guard = (cypher: string) => {
    if (readOnly && isWriteStatement(cypher)) throw new Error('write refused: the browser engine is read-only');
  };
  return {
    kind: 'wasm',
    readOnly,
    async query(cypher, params): Promise<QueryResult> {
      guard(cypher);
      const env = run(db, cypher, params);
      return { columns: env.columns ?? [], rows: env.rows ?? [] };
    },
    async profile(cypher, params) {
      guard(cypher);
      const t0 = performance.now();
      const env = run(db, `PROFILE ${cypher}`, params);
      return { rows: env.rows ?? [], dbHits: sumDbHits(env.plan?.root), ms: performance.now() - t0 };
    },
    async close() {
      db.free();
    },
  };
}

export interface BootOptions {
  /** The seed directory (or its manifest.json), absolute or relative to the worker. */
  seedUrl: string;
  /** Reads a seed file; defaults to fetch. */
  readBytes?: (url: string) => Promise<Uint8Array>;
  onProgress?: (loaded: number, total: number) => void;
}

export interface BootInfo {
  nodes: number;
  rels: number;
  /** Totals of the store the slice came from. */
  source: { nodes: number; rels: number } | null;
  loadMs: number;
  buildMs: number;
}

async function fetchBytes(url: string): Promise<Uint8Array> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`GET ${url}: ${res.status} ${res.statusText}`);
  return new Uint8Array(await res.arrayBuffer());
}

/**
 * Loads the seed into a fresh in-memory store and prepares it as `ferrata build` prepares a pulled one
 * (fulltext and range indexes, catalog, ledger schema). Returns the read-only engine the page queries.
 * The WASM module must already be initialised.
 */
export async function bootSeed(o: BootOptions): Promise<{ engine: Engine; info: BootInfo }> {
  const read = o.readBytes ?? fetchBytes;
  const mUrl = manifestUrl(o.seedUrl);
  const manifest = (await parseSeedBytes(await read(mUrl))) as SeedManifest;
  const db = new RelateDb();
  try {
    const writer = relateEngine(db, false);
    const t0 = performance.now();
    const { nodes, rels } = await loadSeed(
      writer,
      manifest,
      async (path) => (await parseSeedBytes(await read(new URL(path, mUrl).href))) as SeedFile,
      { onProgress: o.onProgress },
    );
    const t1 = performance.now();
    await buildStore(writer);
    const t2 = performance.now();
    return {
      engine: relateEngine(db, true),
      info: { nodes, rels, source: manifest.source ?? null, loadMs: Math.round(t1 - t0), buildMs: Math.round(t2 - t1) },
    };
  } catch (e) {
    db.free();
    throw e;
  }
}

// ---------------------------------------------------------------------------------------- message protocol

export type ToWorker =
  | { type: 'open'; seedUrl: string; wasmUrl?: string }
  | { type: 'query'; id: number; cypher: string; params?: Record<string, unknown>; profile?: boolean };

export type FromWorker =
  | { type: 'progress'; loaded: number; total: number }
  | { type: 'ready'; info: BootInfo }
  | { type: 'failed'; error: string }
  | { type: 'result'; id: number; columns: string[]; rows: Row[]; dbHits?: number; ms?: number }
  | { type: 'error'; id: number; error: string; trap: boolean };

export interface HostDeps {
  /** Initialises the WASM module once; defaults to fetching relate_bg.wasm (or `wasmUrl`). */
  initWasm?: (wasmUrl?: string) => Promise<unknown>;
  readBytes?: (url: string) => Promise<Uint8Array>;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The worker's message handler: one 'open', then queries, answered in order. */
export function createHost(post: (m: FromWorker) => void, deps: HostDeps = {}): (m: ToWorker) => Promise<void> {
  let engine: Engine | null = null;
  let dead = false;
  return async (m) => {
    if (m.type === 'open') {
      try {
        await (deps.initWasm ?? ((u?: string) => init(u ? { module_or_path: u } : undefined)))(m.wasmUrl);
        let last = 0;
        const booted = await bootSeed({
          seedUrl: m.seedUrl,
          readBytes: deps.readBytes,
          onProgress: (loaded, total) => {
            // At most ~100 progress messages per load.
            if (loaded - last >= total / 100 || loaded === total) {
              last = loaded;
              post({ type: 'progress', loaded, total });
            }
          },
        });
        engine = booted.engine;
        post({ type: 'ready', info: booted.info });
      } catch (e) {
        post({ type: 'failed', error: message(e) });
      }
      return;
    }
    if (m.type !== 'query') return;
    if (!engine || dead) {
      post({ type: 'error', id: m.id, error: dead ? 'the browser engine trapped; it is restarting' : 'the browser engine is not ready', trap: dead });
      return;
    }
    try {
      if (m.profile && engine.profile) {
        const r = await engine.profile(m.cypher, m.params);
        post({ type: 'result', id: m.id, columns: Object.keys(r.rows[0] ?? {}), rows: r.rows, dbHits: r.dbHits, ms: r.ms });
      } else {
        const r = await engine.query(m.cypher, m.params);
        post({ type: 'result', id: m.id, columns: r.columns, rows: r.rows });
      }
    } catch (e) {
      // A trapped instance is unusable; the page replaces the worker.
      const trap = isWasmTrap(e);
      if (trap) dead = true;
      post({ type: 'error', id: m.id, error: message(e), trap });
    }
  };
}

// Wire up when loaded as a dedicated worker (never under Node or on the page thread).
declare const WorkerGlobalScope: { new (): unknown } | undefined;
const scope = globalThis as unknown as { postMessage(m: unknown): void; onmessage: ((ev: { data: ToWorker }) => void) | null };
if (typeof WorkerGlobalScope !== 'undefined' && globalThis instanceof (WorkerGlobalScope as unknown as new () => object)) {
  const handle = createHost((m) => scope.postMessage(m));
  // Messages are handled one at a time, in order: execute() is synchronous, and boot finishes before any query.
  let chain = Promise.resolve();
  scope.onmessage = (ev) => {
    chain = chain.then(() => handle(ev.data));
  };
}
