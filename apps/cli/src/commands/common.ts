import { existsSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { loadCatalog, prepareNames, StoreLockedError, type Catalog, type Engine, type Paged } from '@ferrata/core';
import { openNative } from '@ferrata/engine-native';
import { repoRootOrNull } from '../ui/repo';

/** Exit codes: 2 usage, 3 store locked, 1 anything else. */
export class UsageError extends Error {
  readonly exitCode = 2;
}

export const err = (msg: string) => process.stderr.write(`${msg}\n`);

/** `./stores/offshoreleaks` under the repo root, whatever the cwd. */
export function defaultStore(): string {
  const root = repoRootOrNull();
  if (!root) throw new UsageError('cannot locate the Ferrata repo from this install; pass --store <dir>');
  return join(root, 'stores', 'offshoreleaks');
}

/** `--store` is taken relative to the cwd; the default is relative to the repo root. */
export function resolveStore(store?: string): string {
  return store ? (isAbsolute(store) ? store : resolve(process.cwd(), store)) : defaultStore();
}

export const isSlice = (dir: string) => existsSync(join(dir, 'slice.json'));

export interface OpenedStore {
  engine: Engine;
  catalog: Catalog;
  path: string;
  close(): Promise<void>;
}

export interface OpenOptions {
  store?: string;
  readOnly: boolean;
  /** Build the name index now (ask, walk, mcp, ui): one stderr line first. */
  names?: boolean;
  /** Statement timeout in ms. Default 30000. */
  timeoutMs?: number;
}

/** Opens the store once. A full store takes ~30 s and ~8.3 GB at peak, so say so before blocking. */
export async function openStore(o: OpenOptions): Promise<OpenedStore> {
  const path = resolveStore(o.store);
  process.env.RELATE_TELEMETRY = '0';
  if (!existsSync(path)) {
    throw new UsageError(`no store at ${path}; run \`npm run setup\` and pull it, or pass --store <dir> (e.g. --store stores/offshoreleaks-slice)`);
  }
  if (!isSlice(path)) err('opening store… (≈30 s, ≈8.3 GB RAM at peak; use --store stores/offshoreleaks-slice on smaller machines)');
  const engine = openNative(path, { readOnly: o.readOnly, timeoutMs: o.timeoutMs });
  let catalog: Catalog | null;
  try {
    catalog = await loadCatalog(engine);
  } catch (e) {
    await engine.close();
    throw e;
  }
  if (!catalog) {
    await engine.close();
    throw new UsageError(`${path} has no catalog; run \`ferrata build --store ${o.store ?? path}\` first`);
  }
  if (o.names) {
    const n = catalog.labels.reduce((s, l) => s + l.count, 0);
    err(`indexing ${n.toLocaleString('en-US')} names… (once per run)`);
    await prepareNames(engine, catalog);
  }
  return { engine, catalog, path, close: () => engine.close() };
}

/** One-line fix-it and the exit code for an error. */
export function describeError(e: unknown): { message: string; code: number } {
  if (e instanceof UsageError) return { message: e.message, code: 2 };
  if (e instanceof StoreLockedError) return { message: `${e.message}`, code: 3 };
  const msg = e instanceof Error ? e.message : String(e);
  return { message: msg.split('\n')[0] ?? msg, code: 1 };
}

export const usd = (x: number) => `$${x.toFixed(6)}`;

export const jsonSafe = (_k: string, v: unknown) => (typeof v === 'bigint' ? Number(v) : v);

/** One line saying an answer was read in pages (it was over the engine's 256 MB value limit), with the page statement. */
export function pagedLine(p: Paged): string {
  const order = p.order === 'id' ? 'node id' : 'engine';
  return `paged: ${p.pages} page(s) of up to ${p.pageRows} rows in ${order} order (over the engine's 256 MB value limit); page statement:\n${p.statement.replace(/^/gm, '  ')}`;
}
