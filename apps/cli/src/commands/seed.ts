// `ferrata seed`: cuts the browser slice out of the full store. Writes it twice: as the gzipped JSON seed the
// page loads into Relate WASM (apps/web/public/seed/), and as a directory store (stores/offshoreleaks-slice/).
//
// The slice: every Intermediary and Other; every node a recorded walk saw or answered with, and the walk
// ledger itself; the neighbourhood of the canonical walk's anchor; then the 1-hop neighbourhoods of the top
// intermediaries by intermediary_of degree, in rank order, as many of the top 300 as the 120k-node cap holds.
// On the full store that is 6: the top 300 together reach 416k nodes. Relationships are those between two
// slice nodes. The catalog is rebuilt for the slice (buildStore): the full store's counts would not hold on it.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { buildStore, EXCLUDED_LABELS, loadCatalog, type Engine } from '@ferrata/core';
import { openNative } from '@ferrata/engine-native';
import { encodeSeed, exportSeedParts, LEDGER_LABELS, loadSeed, primaryLabel, quoteIdent, type SeedFile, type SeedManifest } from '@ferrata/engine-wasm';

export const SEED_TOP = 300;
export const SEED_MAX_NODES = 120_000;
export const SEED_MAX_GZ_BYTES = 15_000_000;
export const SLICE_MAX_STORE_BYTES = 20_000_000;

const REPO = fileURLToPath(new URL('../../../../', import.meta.url));

export interface SeedOptions {
  /** The full store. Default stores/offshoreleaks. Ignored when `engine` is given. */
  store?: string;
  /** A source engine the caller opened (tests). */
  engine?: Engine;
  /** The seed directory. Default apps/web/public/seed. */
  out?: string;
  /** The slice directory store; null skips it. Default stores/offshoreleaks-slice. */
  sliceStore?: string | null;
  /** Top intermediaries to consider. Default 300. */
  top?: number;
  /** Node cap; also the budget the top intermediaries fill. Default 120,000. */
  maxNodes?: number;
  /** Intermediaries always in the slice. Default SEED_PINS. */
  pins?: number[];
  maxGzBytes?: number;
  maxStoreBytes?: number;
  log?: (msg: string) => void;
}

export interface SeedReport {
  nodes: number;
  rels: number;
  /** Gzipped bytes of the seed files. */
  bytes: number;
  files: number;
  labels: Record<string, number>;
  relTypes: Record<string, number>;
  /** Relationships of slice nodes left out because the other end is not in the slice. */
  cut: number;
  top: { nodeId: number; name: string | null; degree: number }[];
  pinned: { nodeId: number; name: string | null; degree: number }[];
  stoppedAt: SliceSelection['stoppedAt'];
  source: { nodes: number; rels: number };
  out: string;
  sliceStore: string | null;
  storeBytes: number;
  ms: { open: number; select: number; export: number; slice: number };
}

/** A cap the slice broke. `ferrata seed` exits 1 on it. */
export class SeedCapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SeedCapError';
  }
}

const num = (v: unknown) => (typeof v === 'bigint' ? Number(v) : Number(v ?? 0));
const isData = (label: string) => !EXCLUDED_LABELS.has(label);

export interface SelectOptions {
  /** How many top intermediaries (by intermediary_of degree) to consider. Default 300. */
  top?: number;
  /**
   * Node budget for the whole slice, ledger included. Top intermediaries are taken in rank order while their
   * neighbourhoods fit; the first that does not fit ends the list. Unset: all `top` are taken.
   */
  maxNodes?: number;
  /** Intermediaries (node_id) whose neighbourhoods are always in the slice. Default SEED_PINS. */
  pins?: number[];
}

export interface SliceSelection {
  /** Data nodes by label (the ledger's own nodes are not in it). */
  selection: Map<string, Set<number>>;
  /** The top intermediaries taken, in rank order. */
  top: SeedReport['top'];
  /** The pinned intermediaries found in the store. */
  pinned: SeedReport['top'];
  /** The first top intermediary left out for the budget, and the slice size it would have made. */
  stoppedAt: (SeedReport['top'][number] & { rank: number; wouldBe: number }) | null;
  /** Walk, Step and Route nodes, which count against the budget. */
  ledgerNodes: number;
}

/**
 * The canonical walk's anchor: MOSSACK FONSECA & CO. (Panama), 4,364 intermediary_of edges, rank 13 by
 * intermediary_of degree. The six intermediaries above it with the most edges already fill the node cap, so it
 * is pinned: the walk "Mossack (Panama) -> BVI shelf companies" (612) must hold on the slice.
 */
export const SEED_PINS = [11011863];

const DEGREE = 'COUNT { (i)-[:intermediary_of]->() }';

/**
 * Which data nodes the slice holds: every Intermediary and Other, the nodes the walk ledger points at, the
 * neighbourhoods of the pinned intermediaries, then the 1-hop neighbourhoods of the top intermediaries by
 * intermediary_of degree, in rank order, while they fit `maxNodes`.
 */
export async function selectSlice(engine: Engine, o: SelectOptions = {}): Promise<SliceSelection> {
  const topN = o.top ?? SEED_TOP;
  if (!Number.isInteger(topN) || topN < 0) throw new Error(`top must be a non-negative integer, got ${topN}`);
  const selection = new Map<string, Set<number>>();
  let size = 0;
  const has = (label: string, id: number) => selection.get(label)?.has(id) ?? false;
  const add = (label: string, id: number) => {
    const s = selection.get(label) ?? selection.set(label, new Set()).get(label)!;
    if (!s.has(id)) {
      s.add(id);
      size++;
    }
  };
  /** The data neighbours of one intermediary, as label/node_id pairs. */
  const neighbours = async (id: number) => {
    const r = await engine.query('MATCH (:Intermediary {node_id: $id})--(n) RETURN DISTINCT labels(n) AS ls, n.node_id AS id', { id });
    const out: [string, number][] = [];
    for (const row of r.rows) {
      const l = primaryLabel(row.ls as string[]);
      if (l && row.id != null) out.push([l, num(row.id)]);
    }
    return out;
  };

  // A node can carry two labels (ICIJ has Intermediary:Officer nodes); it is kept under the first, sorted.
  for (const label of ['Intermediary', 'Other']) {
    for (const r of (await engine.query(`MATCH (n:${label}) RETURN n.node_id AS id, labels(n) AS ls`)).rows) {
      const l = primaryLabel(r.ls as string[]);
      if (l && r.id != null) add(l, num(r.id));
    }
  }
  // The ledger's own nodes and the data nodes it points at come first: they are the recorded replays.
  const labels = new Set((await engine.query('CALL db.labels() YIELD label RETURN label')).rows.map((r) => String(r.label)));
  let ledgerNodes = 0;
  for (const l of [...LEDGER_LABELS].filter((x) => labels.has(x))) {
    ledgerNodes += num((await engine.query(`MATCH (n:${quoteIdent(l)}) RETURN count(n) AS c`)).rows[0]?.c);
    const r = await engine.query(`MATCH (:${quoteIdent(l)})-->(n) WHERE n.node_id IS NOT NULL RETURN DISTINCT labels(n) AS ls, n.node_id AS id`);
    for (const row of r.rows) {
      const d = primaryLabel(row.ls as string[]);
      if (d) add(d, num(row.id));
    }
  }

  const ranked = async (where: string, params: Record<string, unknown>) =>
    (
      await engine.query(
        `MATCH (i:Intermediary) ${where} WITH i, ${DEGREE} AS d ORDER BY d DESC, i.node_id ASC LIMIT $top\n` +
          'RETURN i.node_id AS id, i.name AS name, d',
        params,
      )
    ).rows.map((r) => ({ nodeId: num(r.id), name: r.name == null ? null : String(r.name), degree: num(r.d) }));

  const pinned = (o.pins ?? SEED_PINS).length ? await ranked('WHERE i.node_id IN $pins', { pins: o.pins ?? SEED_PINS, top: (o.pins ?? SEED_PINS).length }) : [];
  for (const p of pinned) for (const [l, id] of await neighbours(p.nodeId)) add(l, id);

  const top: SeedReport['top'] = [];
  let stoppedAt: SliceSelection['stoppedAt'] = null;
  const candidates = await ranked('', { top: topN });
  for (let k = 0; k < candidates.length; k++) {
    const c = candidates[k]!;
    const fresh = (await neighbours(c.nodeId)).filter(([l, id]) => !has(l, id));
    const unique = new Set(fresh.map(([l, id]) => `${l}\u0000${id}`));
    if (o.maxNodes !== undefined && size + unique.size + ledgerNodes > o.maxNodes) {
      stoppedAt = { ...c, rank: k + 1, wouldBe: size + unique.size + ledgerNodes };
      break;
    }
    for (const [l, id] of fresh) add(l, id);
    top.push(c);
  }
  return { selection, top, pinned, stoppedAt, ledgerNodes };
}

/**
 * Data nodes and relationships in the source store. Nodes are counted once each (catalog label counts count an
 * Intermediary:Officer node twice): every node, less the catalog's and the ledger's own.
 */
async function sourceSize(engine: Engine): Promise<{ nodes: number; rels: number }> {
  let nodes = num((await engine.query('MATCH (n) RETURN count(n) AS c')).rows[0]?.c);
  for (const l of (await engine.query('CALL db.labels() YIELD label RETURN label')).rows.map((r) => String(r.label)).filter((x) => !isData(x))) {
    nodes -= num((await engine.query(`MATCH (n:${quoteIdent(l)}) RETURN count(n) AS c`)).rows[0]?.c);
  }
  const cat = await loadCatalog(engine);
  const rels = cat
    ? cat.relTypes.reduce((s, r) => s + r.count, 0)
    : num((await engine.query('MATCH ()-[r]->() RETURN count(r) AS c')).rows[0]?.c);
  return { nodes, rels };
}

function dirBytes(dir: string): number {
  let n = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    n += e.isDirectory() ? dirBytes(p) : statSync(p).size;
  }
  return n;
}

const SEED_FILE = /^(manifest\.json|(nodes|rels)-.+\.json\.gz)$/;
const mb = (n: number) => `${(n / 1e6).toFixed(2)} MB`;

function attribution(m: SeedManifest, where: string): string {
  return `# Attribution: Offshore Leaks slice

${where} holds a slice of the **ICIJ Offshore Leaks Database**: ${m.nodes.toLocaleString('en-US')} nodes and
${m.rels.toLocaleString('en-US')} relationships, cut by \`ferrata seed\` from \`stores/offshoreleaks/\`
(${m.source ? `${m.source.nodes.toLocaleString('en-US')} nodes, ${m.source.rels.toLocaleString('en-US')} relationships` : 'the full store'}).
The slice holds every Intermediary and Other, the walk ledger and the nodes recorded walks reference, and the
1-hop neighbourhoods of the canonical walk's anchor and of the ${String(m.slice?.top ?? '')} intermediaries with the most
\`intermediary_of\` edges (as many as a 120,000-node slice holds).

- Data: International Consortium of Investigative Journalists (ICIJ), Offshore Leaks Database,
  <https://offshoreleaks.icij.org>, as pulled from the Neo4j Labs public demo server (see
  \`stores/offshoreleaks/ATTRIBUTION.md\`).
- License: [Open Database License (ODbL) v1.0](https://opendatacommons.org/licenses/odbl/1-0/) for the database,
  [CC BY-SA](https://creativecommons.org/licenses/by-sa/4.0/) for its contents. This slice is a derived database
  shared under the same terms. Credit: ICIJ Offshore Leaks Database.

There are legitimate uses for offshore companies and trusts. We do not intend to suggest or imply that any
persons, companies or other entities included in the ICIJ Offshore Leaks Database have broken the law or
otherwise acted improperly.
`;
}

/**
 * Cuts the slice and writes the seed (and the slice store). Throws SeedCapError, before writing anything, when the
 * slice is over the node or gzip cap; the store cap is checked once the store is built and cleaned.
 */
export async function exportSeed(o: SeedOptions = {}): Promise<SeedReport> {
  const log = o.log ?? ((m: string) => process.stderr.write(`ferrata seed: ${m}\n`));
  const out = resolve(o.out ?? join(REPO, 'apps', 'web', 'public', 'seed'));
  const sliceStore = o.sliceStore === null ? null : resolve(o.sliceStore ?? join(REPO, 'stores', 'offshoreleaks-slice'));
  const maxNodes = o.maxNodes ?? SEED_MAX_NODES;
  const maxGz = o.maxGzBytes ?? SEED_MAX_GZ_BYTES;
  const maxStore = o.maxStoreBytes ?? SLICE_MAX_STORE_BYTES;
  const topN = o.top ?? SEED_TOP;

  const t0 = performance.now();
  const owned = !o.engine;
  const source = o.engine ?? openNative(o.store ?? join(REPO, 'stores', 'offshoreleaks'), { readOnly: true, timeoutMs: 30 * 60 * 1000 });
  try {
    await source.query('RETURN 1');
    const tOpen = performance.now();
    if (owned) log(`opened the source store read-only in ${((tOpen - t0) / 1000).toFixed(1)} s`);

    const size = await sourceSize(source);
    const { selection, top, pinned, stoppedAt, ledgerNodes } = await selectSlice(source, { top: topN, maxNodes, pins: o.pins });
    const selected = [...selection.values()].reduce((s, x) => s + x.size, 0);
    const tSelect = performance.now();
    log(
      `selected ${selected} data nodes and ${ledgerNodes} ledger nodes in ${((tSelect - tOpen) / 1000).toFixed(1)} s: ` +
        `${pinned.length} pinned, top ${top.length} of ${topN} intermediaries` +
        (stoppedAt ? ` (#${stoppedAt.rank} ${stoppedAt.name} would make ${stoppedAt.wouldBe} nodes)` : ''),
    );
    // What must be in the slice (Intermediary, Other, the ledger and its nodes, the pins) is over the cap.
    if (selected + ledgerNodes > maxNodes) throw new SeedCapError(`slice has ${selected + ledgerNodes} nodes > ${maxNodes}`);

    const parts = await exportSeedParts(source, selection, { ledger: true });
    const enc = encodeSeed(parts, (s) => gzipSync(s, { level: 9 }), {
      source: size,
      slice: {
        rule:
          'every Intermediary and Other; the walk ledger and the nodes its walks saw or answered with; the 1-hop ' +
          'neighbourhoods of the pinned intermediaries, then of the top intermediaries by intermediary_of degree in rank order while the node cap holds',
        maxNodes,
        topConsidered: topN,
        top: top.length,
        topMinDegree: top.at(-1)?.degree ?? null,
        pinned: pinned.map((p) => p.nodeId),
        stoppedAt: stoppedAt ? { rank: stoppedAt.rank, nodeId: stoppedAt.nodeId, degree: stoppedAt.degree, wouldBe: stoppedAt.wouldBe } : null,
        cut: parts.cut,
      },
    });
    const m = enc.manifest;
    const tExport = performance.now();
    log(`exported ${m.nodes} nodes, ${m.rels} relationships (${parts.cut} cut at the edge) as ${enc.files.length} files, ${mb(m.bytes)} gzipped, in ${((tExport - tSelect) / 1000).toFixed(1)} s`);
    if (m.nodes > maxNodes) throw new SeedCapError(`slice has ${m.nodes} nodes > ${maxNodes}`);
    const manifestJson = JSON.stringify(m, null, 2) + '\n';
    const total = m.bytes + Buffer.byteLength(manifestJson);
    if (total > maxGz) throw new SeedCapError(`seed is ${total} bytes gzipped > ${maxGz}`);

    // Replace the seed files, leaving anything else in the directory alone.
    mkdirSync(out, { recursive: true });
    for (const f of readdirSync(out)) if (SEED_FILE.test(f)) rmSync(join(out, f));
    for (const f of enc.files) writeFileSync(join(out, f.path), f.data);
    writeFileSync(join(out, 'manifest.json'), manifestJson);
    writeFileSync(join(out, 'ATTRIBUTION.md'), attribution(m, 'This directory'));
    log(`wrote ${out}`);

    let storeBytes = 0;
    if (sliceStore) {
      await writeSliceStore(sliceStore, m, enc.files, log);
      storeBytes = dirBytes(sliceStore);
      log(`slice store ${sliceStore}: ${mb(storeBytes)}`);
      if (storeBytes > maxStore) throw new SeedCapError(`slice store is ${storeBytes} bytes > ${maxStore}`);
    }
    const tSlice = performance.now();
    return {
      nodes: m.nodes,
      rels: m.rels,
      bytes: total,
      files: enc.files.length,
      labels: m.labels,
      relTypes: m.relTypes,
      cut: parts.cut,
      top,
      pinned,
      stoppedAt,
      source: size,
      out,
      sliceStore,
      storeBytes,
      ms: {
        open: Math.round(tOpen - t0),
        select: Math.round(tSelect - tOpen),
        export: Math.round(tExport - tSelect),
        slice: Math.round(tSlice - tExport),
      },
    };
  } finally {
    if (owned) await source.close();
  }
}

/**
 * Loads the seed into a fresh directory store with the same loader the browser uses, prepares it with
 * buildStore, checkpoints it, then runs scripts/clean-store.mjs on it.
 */
async function writeSliceStore(dir: string, m: SeedManifest, files: { path: string; data: Uint8Array }[], log: (s: string) => void) {
  const byPath = new Map(files.map((f) => [f.path, f.data]));
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const t0 = performance.now();
  const engine = openNative(dir, { readOnly: false, timeoutMs: 30 * 60 * 1000 });
  try {
    await loadSeed(engine, m, async (p) => {
      const data = byPath.get(p);
      if (!data) throw new Error(`seed file ${p} is missing`);
      return JSON.parse(gunzipSync(data).toString('utf8')) as SeedFile;
    });
    const t1 = performance.now();
    await buildStore(engine);
    log(`slice store loaded in ${((t1 - t0) / 1000).toFixed(1)} s, built in ${((performance.now() - t1) / 1000).toFixed(1)} s`);
  } finally {
    await engine.close(); // checkpoints the writer
  }
  writeFileSync(join(dir, 'slice.json'), JSON.stringify({ format: m.format, nodes: m.nodes, rels: m.rels, source: m.source, slice: m.slice }, null, 2) + '\n');
  writeFileSync(join(dir, 'ATTRIBUTION.md'), attribution(m, 'This directory store'));
  const clean = join(REPO, 'scripts', 'clean-store.mjs');
  if (existsSync(clean)) {
    const r = spawnSync(process.execPath, [clean, dir], { encoding: 'utf8' });
    for (const line of `${r.stdout ?? ''}${r.stderr ?? ''}`.split('\n').filter(Boolean)) log(`  ${line}`);
    if (r.status !== 0) throw new Error(`clean-store failed on ${dir}`);
  }
}

