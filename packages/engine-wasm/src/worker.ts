// The browser engine's worker: Relate WASM, the seed loaded into it, and the query loop.
// Runs as a dedicated Worker (index.ts spawns it); the same functions run under Node in tests.
import init, { RelateDb } from '@relate/relate-wasm';
import { isWasmTrap } from '@relate/relate-wasm/trap.js';
import { buildCatalog, ensureLedgerSchema, loadCatalog, writeCatalog, type Engine, type QueryResult, type Row } from '@ferrata/core';
import { writeRefusal } from './guard';
import { createNameIndexes, loadSeed, manifestUrl, parseSeedBytes, prepareSeeded, type BootProgress, type SeedFile, type SeedManifest } from './seed';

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
    const why = readOnly ? writeRefusal(cypher) : null;
    if (why) throw new Error(`refused: ${why}`);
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
  onProgress?: (p: BootProgress) => void;
  batch?: number;
  /**
   * Leave the name indexes (~0.4 s each in the browser) to `afterReady`, so the page is usable sooner: the cursor
   * resolves names in process, and a name filter scans its label until they exist.
   */
  deferNameIndexes?: boolean;
}

export interface BootInfo {
  nodes: number;
  rels: number;
  /** Totals of the store the slice came from. */
  source: { nodes: number; rels: number } | null;
  /** What the page shows about the data, e.g. "browser slice · story-centred N of 1,969,309 nodes". */
  banner: string | null;
  /** 'seed': the catalog came with the seed; 'built': the seed had none, so it was built here (slow). */
  catalog: 'seed' | 'built';
  /** Manifest and files fetched and parsed, nodes and relationships created. */
  loadMs: number;
  /** Range indexes and ledger schema. */
  indexMs: number;
  catalogMs: number;
  /** 'deferred': built by afterReady, after the page heard 'ready'. */
  nameIndexes: 'built' | 'deferred';
}

async function fetchBytes(url: string): Promise<Uint8Array> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`GET ${url}: ${res.status} ${res.statusText}`);
  return new Uint8Array(await res.arrayBuffer());
}

/**
 * Loads the seed into a fresh in-memory store, then adds only what the cursor needs that the seed does not carry:
 * node_id and name range indexes, and the ledger schema when the seed has routes. The catalog comes with the seed (computed natively by
 * `ferrata seed`); a seed without one gets it built here, which on the full slice costs ~11 s. No fulltext index:
 * the cursor resolves names in process. Returns the read-only engine the page queries.
 * The WASM module must already be initialised.
 */
export async function bootSeed(o: BootOptions): Promise<{ engine: Engine; info: BootInfo; afterReady: () => Promise<void> }> {
  const read = o.readBytes ?? fetchBytes;
  const mUrl = manifestUrl(o.seedUrl);
  const t0 = performance.now();
  o.onProgress?.({ phase: 'manifest', loaded: 0, total: 1 });
  const manifest = (await parseSeedBytes(await read(mUrl))) as SeedManifest;
  const db = new RelateDb();
  try {
    const writer = relateEngine(db, false);
    const { nodes, rels, named } = await loadSeed(
      writer,
      manifest,
      async (path) => (await parseSeedBytes(await read(new URL(path, mUrl).href))) as SeedFile,
      { onProgress: o.onProgress, batch: o.batch },
    );
    const t1 = performance.now();
    o.onProgress?.({ phase: 'indexes', loaded: 0, total: 1 });
    // The page never writes the ledger; route recall needs the vector index only when there are routes.
    await prepareSeeded(writer, {
      named,
      nameIndexes: !o.deferNameIndexes,
      ...(manifest.labels.Route ? { ledgerSchema: ensureLedgerSchema } : {}),
    });
    const t2 = performance.now();
    o.onProgress?.({ phase: 'catalog', loaded: 0, total: 1 });
    let catalog: BootInfo['catalog'] = 'seed';
    if (!(await loadCatalog(writer))) {
      await writeCatalog(writer, await buildCatalog(writer));
      catalog = 'built';
    }
    const t3 = performance.now();
    o.onProgress?.({ phase: 'ready', loaded: 1, total: 1 });
    return {
      engine: relateEngine(db, true),
      afterReady: async () => {
        if (o.deferNameIndexes) await createNameIndexes(writer, named);
      },
      info: {
        nodes,
        rels,
        source: manifest.source ?? null,
        banner: manifest.banner ?? null,
        catalog,
        loadMs: Math.round(t1 - t0),
        indexMs: Math.round(t2 - t1),
        catalogMs: Math.round(t3 - t2),
        nameIndexes: o.deferNameIndexes ? 'deferred' : 'built',
      },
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
  | ({ type: 'progress' } & BootProgress)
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
        let last = { phase: '', loaded: 0 };
        const booted = await bootSeed({
          seedUrl: m.seedUrl,
          readBytes: deps.readBytes,
          deferNameIndexes: true,
          onProgress: (p) => {
            // Every phase change, and at most ~100 messages within a phase.
            if (p.phase !== last.phase || p.loaded - last.loaded >= p.total / 100 || p.loaded === p.total) {
              last = { phase: p.phase, loaded: p.loaded };
              post({ type: 'progress', ...p });
            }
          },
        });
        engine = booted.engine;
        post({ type: 'ready', info: booted.info });
        // Before any query is handled: the first one waits for these, not the progress bar. They only speed up
        // name filters, so a failure here leaves a working engine.
        await booted.afterReady().catch(() => undefined);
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
    // handle() reports its own errors; the catch keeps one unexpected throw from stalling every later message.
    chain = chain
      .then(() => handle(ev.data))
      .catch((e) => {
        const id = (ev.data as { id?: number }).id;
        if (ev.data.type === 'query' && id !== undefined) scope.postMessage({ type: 'error', id, error: message(e), trap: false });
        else scope.postMessage({ type: 'failed', error: message(e) });
      });
  };
}
