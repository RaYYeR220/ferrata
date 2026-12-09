// Which engine this page talks to. `ferrata ui` answers GET /meta: then the full store (or whatever store it
// holds) runs natively behind /query. Any other host (GitHub Pages, `vite preview`) has no /meta, so the page
// boots Relate WASM in a worker over the seed slice that ships with the build. `ferrata ui` binds 127.0.0.1 only,
// so a page on any other host never asks for /meta (no 404 in the console on GitHub Pages).
import { loadCatalog, prepareNames, type Catalog, type Engine, type NameIndex } from '@ferrata/core';
import { fetchMeta, openHttp, type UiMeta } from '@ferrata/engine-http';
import type { BootProgress } from '@ferrata/engine-wasm';
import { RemoteNameIndex } from './names';

export type EngineMode = 'http' | 'wasm';

export interface EngineInfo {
  mode: EngineMode;
  /** "full graph · 1,969,309 nodes" / "browser slice · story-centred N of 1,969,309 nodes". */
  banner: string;
  /** The store is the slice, not the full graph. */
  slice: boolean;
  nodes: number;
  rels: number;
  /** `ferrata ui --record`: walks can be written to the ledger. */
  record: boolean;
  /** WASM: boot wall time in ms. */
  bootMs?: number;
}

export interface OpenedEngine {
  engine: Engine;
  catalog: Catalog;
  info: EngineInfo;
  /** HTTP mode: the server's name index (the page never pulls every name over /query). WASM: built in the page. */
  remote: RemoteNameIndex | null;
  /** WASM: the in-page name index build, shared by every cursor on this engine. */
  names: Promise<NameIndex> | null;
}

/**
 * The site root (ends with '/'): '/' under `ferrata ui`, '/ferrata/' on GitHub Pages. The workbench page is app/, one
 * level below the landing, so a relative base ('./', the default build) resolves from the page's parent directory.
 */
const base = import.meta.env.BASE_URL;
export const BASE = new URL(base.startsWith('/') ? base : '../', new URL('./', window.location.href)).href;

/** A loopback host name: where `ferrata ui` can be (it binds 127.0.0.1). */
export function isLoopback(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h.endsWith('.localhost') || h === '::1' || /^127(\.\d{1,3}){3}$/.test(h);
}

/** `ferrata ui`'s description of its store, or null on a static host. */
export async function probeServer(hostname: string = window.location.hostname): Promise<UiMeta | null> {
  if (!isLoopback(hostname)) return null;
  try {
    const meta = await fetchMeta(BASE, { timeoutMs: 3000 });
    if ((meta.mode === 'full' || meta.mode === 'slice') && typeof meta.nodes === 'number' && typeof meta.banner === 'string') return meta;
  } catch {
    // Not served by ferrata ui (404, HTML fallback, or no server): the browser engine takes over.
  }
  return null;
}

export interface SeedSummary {
  banner: string | null;
  nodes: number;
  bytes: number;
  source: { nodes: number; rels: number } | null;
}

/** The seed manifest's banner and size, fetched before the boot so the banner shows at once. */
export async function seedSummary(): Promise<SeedSummary | null> {
  try {
    const r = await fetch(`${BASE}seed/manifest.json`);
    if (!r.ok) return null;
    const m = (await r.json()) as { banner?: string; nodes?: number; bytes?: number; source?: { nodes: number; rels: number } };
    return { banner: m.banner ?? null, nodes: m.nodes ?? 0, bytes: m.bytes ?? 0, source: m.source ?? null };
  } catch {
    return null;
  }
}

/** Opens the engine this host offers: HTTP if /meta answers, else WASM over the seed. */
export async function openEngine(meta: UiMeta | null, onProgress: (p: BootProgress) => void): Promise<OpenedEngine> {
  if (meta) {
    const engine = openHttp(BASE);
    const catalog = await loadCatalog(engine);
    if (!catalog) throw new Error('the store has no catalog; run `ferrata build` on it first');
    return {
      engine,
      catalog,
      remote: new RemoteNameIndex(BASE),
      names: null,
      info: {
        mode: 'http',
        // Served natively, the slice is not "in the browser": its banner says what it is.
        banner: meta.banner.replace(/^browser slice/, 'slice'),
        slice: meta.mode === 'slice',
        nodes: meta.nodes,
        rels: meta.rels,
        record: meta.record,
      },
    };
  }
  const t0 = performance.now();
  const { openWasm } = await import('@ferrata/engine-wasm');
  const engine = await openWasm({ seedUrl: `${BASE}seed/`, onProgress });
  const catalog = await loadCatalog(engine);
  if (!catalog) throw new Error('the seed carries no catalog');
  const bootMs = Math.round(performance.now() - t0);
  const info = engine.info;
  const names = prepareNames(engine, catalog);
  // A failed build is retried by the next find(), which reports it; nothing else waits on this promise.
  names.catch(() => undefined);
  return {
    engine,
    catalog,
    remote: null,
    // 111k names through the worker, about a second; find() waits for it, nothing else does.
    names,
    info: {
      mode: 'wasm',
      banner: info.banner ?? `browser slice · ${info.nodes.toLocaleString('en-US')} nodes`,
      slice: true,
      nodes: info.nodes,
      rels: info.rels,
      record: false,
      bootMs,
    },
  };
}
