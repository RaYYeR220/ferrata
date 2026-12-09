// The browser seed: a slice of a Relate store as gzipped JSON files plus a manifest, loaded into an empty
// store with UNWIND batches. Relate WASM cannot open .rl or directory stores, so this is how data gets in.
// Browser-safe, and no runtime imports: no node: modules, nothing from core (the page thread loads this).
import type { Engine } from '@ferrata/core';

export const SEED_FORMAT = 'ferrata-seed/1';
/**
 * Rows per UNWIND statement. With the literal-map CREATE below, Relate WASM writes about 18k nodes and 17k
 * relationships a second at 1k-5k rows; node batches of 10k and more are slower (the returned ids), and
 * SET n = map is about 3.5x slower than a literal map.
 */
export const SEED_BATCH = 5000;
/** The key of nodes that have no node_id (ledger, catalog): a row's rank, only in the files, never stored. */
export const SEED_KEY = '_sid';

/** A property that JSON cannot carry with its type: a FLOAT that may be integral, or a vector. */
export type SeedCoerce = 'float' | { vector: number; dtype: string };

export interface SeedNodeFile {
  /** The label relationships find these nodes by (the first of their labels, sorted). */
  label: string;
  /** All the nodes' labels, when they have more than `label` (ICIJ has Intermediary:Officer nodes). */
  labels?: string[];
  /** node_id for data nodes, SEED_KEY for ledger and catalog nodes. */
  key: string;
  types?: Record<string, SeedCoerce>;
  rows: Record<string, unknown>[];
}

export interface SeedRelFile {
  type: string;
  from: string;
  fromKey: string;
  to: string;
  toKey: string;
  types?: Record<string, SeedCoerce>;
  /** [startKey, endKey] or [startKey, endKey, props]. */
  rows: ([number, number] | [number, number, Record<string, unknown>])[];
}

export interface SeedFileEntry {
  path: string;
  kind: 'nodes' | 'rels';
  /** Node labels (A:B), or relationship type. */
  name: string;
  count: number;
  /** Gzipped size. */
  bytes: number;
}

export interface SeedManifest {
  format: typeof SEED_FORMAT;
  nodes: number;
  rels: number;
  /** Nodes per label; a node with two labels counts under both. */
  labels: Record<string, number>;
  relTypes: Record<string, number>;
  /** Gzipped bytes of every file the manifest lists. */
  bytes: number;
  /** Whether the seed carries its own catalog (FerrataCatalog and children), so the page need not build one. */
  catalog?: boolean;
  /** Totals of the store the slice was cut from. */
  source?: { nodes: number; rels: number };
  /** The line the page shows about what it holds. */
  banner?: string;
  /** How the slice was chosen. */
  slice?: Record<string, unknown>;
  files: SeedFileEntry[];
}

export type SeedFile = SeedNodeFile | SeedRelFile;

export type BootPhase = 'manifest' | 'nodes' | 'rels' | 'indexes' | 'catalog' | 'ready';
/** Boot progress: the phase, and the rows (or steps) done of the phase's total. */
export interface BootProgress {
  phase: BootPhase;
  loaded: number;
  total: number;
}

/** Labels and types come from the source store's own schema; quote them anyway. */
export const quoteIdent = (id: string) => '`' + id.replace(/`/g, '``') + '`';

/** Same index names as core's buildStore, so its IF NOT EXISTS finds them. */
const rangeIndex = (label: string, key: string) => quoteIdent(`ferrata_${label.toLowerCase()}_${key}`);

/** The value expression for one key of row `src`: the plain value, or its coercion. */
function valueOf(src: string, key: string, t: SeedCoerce | undefined): string {
  const v = `${src}.${quoteIdent(key)}`;
  if (t === undefined) return v;
  if (t === 'float') return `toFloat(${v})`;
  return `CASE WHEN ${v} IS NULL THEN null ELSE vector(${v}, ${Number(t.vector)}, ${t.dtype.replace(/[^A-Za-z0-9_]/g, '')}) END`;
}

/** `{k: r.k, …}` over `keys`. A CREATE with a literal map stores no null entries. */
const literalMap = (src: string, keys: string[], types: Record<string, SeedCoerce> | undefined) =>
  `{${keys.map((k) => `${quoteIdent(k)}: ${valueOf(src, k, types?.[k])}`).join(', ')}}`;

const SEP = '\u0000';

export interface LoadSeedOptions {
  batch?: number;
  onProgress?: (p: BootProgress) => void;
}

export interface LoadedSeed {
  nodes: number;
  rels: number;
  /** Labels whose nodes have a name, for prepareSeeded's name indexes. */
  named: string[];
}

/**
 * Loads a seed into an empty, writable engine, with no schema change on the way (every index or constraint
 * statement costs Relate WASM ~0.3 s whatever the data). Nodes are created with a literal property map, one
 * statement per batch and key set, and return their internal ids; relationships find their ends by those ids.
 * SEED_KEY is only a key in the files, never stored. Every batch is checked: a relationship whose end is missing
 * fails the load instead of being dropped.
 */
export async function loadSeed(
  engine: Engine,
  manifest: SeedManifest,
  read: (path: string) => Promise<SeedFile>,
  opts: LoadSeedOptions = {},
): Promise<LoadedSeed> {
  if (manifest.format !== SEED_FORMAT) throw new Error(`unknown seed format ${String(manifest.format)}; expected ${SEED_FORMAT}`);
  if (engine.readOnly) throw new Error('loadSeed needs a writable engine');
  const batch = opts.batch ?? SEED_BATCH;
  const idOf = new Map<string, unknown>(); // label + key value -> internal id
  const named = new Set<string>();
  let nodes = 0;
  let rels = 0;
  opts.onProgress?.({ phase: 'nodes', loaded: 0, total: manifest.nodes });

  for (const f of manifest.files.filter((x) => x.kind === 'nodes')) {
    const file = (await read(f.path)) as SeedNodeFile;
    if (!Array.isArray(file.rows) || typeof file.label !== 'string') throw new Error(`seed file ${f.path} is not a node file`);
    const all = file.labels ?? [file.label];
    const labels = all.map(quoteIdent).join(':');
    for (let i = 0; i < file.rows.length; i += batch) {
      const rows = file.rows.slice(i, i + batch);
      // Rows that share a key set share a statement: a literal map evaluates every key it lists, null or not.
      const byKeys = new Map<string, number[]>();
      rows.forEach((r, j) => {
        const ks = Object.keys(r).filter((k) => k !== SEED_KEY).sort().join(SEP);
        (byKeys.get(ks) ?? byKeys.set(ks, []).get(ks)!).push(j);
      });
      for (const [ks, at] of byKeys) {
        const keys = ks ? ks.split(SEP) : [];
        if (keys.includes('name')) for (const l of all) named.add(l);
        // id() (deprecated, supported by Relate 1.5): a number per new node for the relationship pass to match on.
        const r = await engine.query(`UNWIND $rows AS r CREATE (n:${labels} ${literalMap('r', keys, file.types)}) RETURN id(n) AS i`, {
          rows: at.map((j) => rows[j]),
        });
        if (r.rows.length !== at.length) throw new Error(`seed file ${f.path}: created ${r.rows.length} of ${at.length} nodes`);
        at.forEach((j, n) => {
          const key = `${file.label}${SEP}${String(rows[j]![file.key])}`;
          if (idOf.has(key)) throw new Error(`seed file ${f.path}: two ${file.label} nodes have ${file.key} ${String(rows[j]![file.key])}`);
          idOf.set(key, r.rows[n]!.i);
        });
      }
      nodes += rows.length;
      opts.onProgress?.({ phase: 'nodes', loaded: nodes, total: manifest.nodes });
    }
  }

  opts.onProgress?.({ phase: 'rels', loaded: 0, total: manifest.rels });
  for (const f of manifest.files.filter((x) => x.kind === 'rels')) {
    const file = (await read(f.path)) as SeedRelFile;
    if (!Array.isArray(file.rows) || typeof file.type !== 'string') throw new Error(`seed file ${f.path} is not a relationship file`);
    const end = (label: string, key: number) => {
      const id = idOf.get(`${label}${SEP}${String(key)}`);
      if (id === undefined) throw new Error(`seed file ${f.path}: no ${label} node with key ${key}`);
      return id;
    };
    for (let i = 0; i < file.rows.length; i += batch) {
      const rows = file.rows.slice(i, i + batch).map(([s, e, p]) => ({ s: end(file.from, s), e: end(file.to, e), p: p ?? {} }));
      const keys = [...new Set(rows.flatMap((r) => Object.keys(r.p)))].sort();
      const cypher =
        'UNWIND $rows AS r MATCH (a), (b) WHERE id(a) = r.s AND id(b) = r.e\n' +
        `CREATE (a)-[x:${quoteIdent(file.type)} ${literalMap('r.p', keys, file.types)}]->(b) RETURN count(*) AS c`;
      const c = Number((await engine.query(cypher, { rows })).rows[0]?.c ?? 0);
      if (c !== rows.length) throw new Error(`seed file ${f.path}: created ${c} of ${rows.length} relationships`);
      rels += c;
      opts.onProgress?.({ phase: 'rels', loaded: rels, total: manifest.rels });
    }
  }

  if (nodes !== manifest.nodes || rels !== manifest.rels) {
    throw new Error(`seed manifest promises ${manifest.nodes} nodes and ${manifest.rels} relationships; loaded ${nodes} and ${rels}`);
  }
  return { nodes, rels, named: [...named].sort() };
}

export interface PrepareOptions {
  /** Labels that have names (loadSeed's `named`); read from the schema when not given. */
  named?: string[];
  /** Create the name indexes too. Default true; the browser builds them after it reports ready (createNameIndexes). */
  nameIndexes?: boolean;
  /** A fulltext index statement to run too (core FULLTEXT_DDL), for Cypher users; the cursor does not use it. */
  fulltext?: string;
  /** Creates the walk-ledger schema (core ensureLedgerSchema). */
  ledgerSchema?: (engine: Engine) => Promise<void>;
}

/**
 * What a loaded seed needs before the cursor reads it, and nothing that rescans the data: node_id range indexes
 * on every data label and name indexes where the label has names (same names as core's buildStore), then
 * whatever else is asked for. Returns the statements it ran.
 */
export async function prepareSeeded(engine: Engine, o: PrepareOptions = {}): Promise<string[]> {
  const labels = (await engine.query('CALL db.labels() YIELD label RETURN label')).rows
    .map((r) => String(r.label))
    .filter((l) => !CATALOG_LABELS.has(l) && !LEDGER_LABELS.has(l))
    .sort();
  let named = new Set(o.named ?? []);
  if (!o.named) {
    for (const r of (await engine.query('CALL db.schema.nodeTypeProperties() YIELD nodeType, propertyName RETURN nodeType, propertyName')).rows) {
      if (r.propertyName !== 'name') continue;
      for (const l of String(r.nodeType).split(':')) named.add(l.replace(/^`|`$/g, ''));
    }
  }
  const ddl: string[] = [];
  for (const l of labels) {
    ddl.push(`CREATE RANGE INDEX ${rangeIndex(l, 'node_id')} IF NOT EXISTS FOR (n:${quoteIdent(l)}) ON (n.node_id)`);
    if (named.has(l) && o.nameIndexes !== false) ddl.push(nameIndexDdl(l));
  }
  if (o.fulltext) ddl.push(o.fulltext);
  for (const stmt of ddl) await engine.query(stmt);
  if (o.ledgerSchema) await o.ledgerSchema(engine);
  return ddl;
}

const nameIndexDdl = (l: string) => `CREATE RANGE INDEX ${rangeIndex(l, 'name')} IF NOT EXISTS FOR (n:${quoteIdent(l)}) ON (n.name)`;

/** The name range indexes prepareSeeded leaves out with `nameIndexes: false`. */
export async function createNameIndexes(engine: Engine, named: string[]): Promise<string[]> {
  const ddl = named.filter((l) => !CATALOG_LABELS.has(l) && !LEDGER_LABELS.has(l)).map(nameIndexDdl);
  for (const stmt of ddl) await engine.query(stmt);
  return ddl;
}

// ------------------------------------------------------------------------------------------------- export

/** The catalog (FerrataCatalog and its children): exported whole with `catalog`, keyed by SEED_KEY. */
export const CATALOG_LABELS: ReadonlySet<string> = new Set(['FerrataCatalog', 'FLabel', 'FRelType', 'FProp']);
/** The walk ledger: exported whole, keyed by SEED_KEY. */
export const LEDGER_LABELS: ReadonlySet<string> = new Set(['Walk', 'Step', 'Route']);

const isDataLabel = (l: string) => !CATALOG_LABELS.has(l) && !LEDGER_LABELS.has(l);
/** A node's data labels, sorted. */
export const dataLabels = (labels: string[]): string[] => labels.filter(isDataLabel).sort();
/** The label a data node is selected and matched by: the first of its data labels, sorted. */
export const primaryLabel = (labels: string[]): string | null => dataLabels(labels)[0] ?? null;

export interface SeedParts {
  nodes: SeedNodeFile[];
  rels: SeedRelFile[];
  /** Relationships of selected nodes left out because their other end is outside the selection. */
  cut: number;
}

type Num = number | bigint;
const toNum = (v: unknown, what: string): number => {
  if (typeof v === 'number') return v;
  if (typeof v === 'bigint') {
    const n = Number(v);
    if (!Number.isSafeInteger(n)) throw new Error(`${what}: integer ${v} does not fit a JSON number`);
    return n;
  }
  throw new Error(`${what}: expected a number, got ${typeof v}`);
};

/** Plain JSON for one property value; fails on anything JSON would silently change. */
function plain(v: unknown, what: string): unknown {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error(`${what}: ${v} has no JSON form`);
    return v;
  }
  if (typeof v === 'bigint') return toNum(v, what);
  if (Array.isArray(v)) return v.map((x) => plain(x, what));
  if (ArrayBuffer.isView(v)) return Array.from(v as unknown as ArrayLike<number>);
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    // A decoded vector: native {dtype, values}, WASM {type, dim, values}.
    if ('values' in o && ('dtype' in o || 'dim' in o)) return Array.from(o.values as ArrayLike<number>);
  }
  throw new Error(`${what}: unsupported property value ${JSON.stringify(v)?.slice(0, 80)}`);
}

function sortedProps(p: unknown, coerce: Record<string, SeedCoerce> | undefined, what: string): Record<string, unknown> {
  const src = (p ?? {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(src).sort()) {
    const v = src[k];
    if (v === null || v === undefined) continue;
    const isVector = typeof v === 'object' && !Array.isArray(v) && !ArrayBuffer.isView(v) && 'values' in (v as object);
    if (isVector && typeof coerce?.[k] !== 'object') throw new Error(`${what}.${k}: a vector the schema does not declare`);
    out[k] = plain(v, `${what}.${k}`);
  }
  return out;
}

/**
 * Which keys need a type the JSON value does not carry, from the store's schema. FLOAT-only keys come back as
 * toFloat, vectors as vector(...). Temporal and spatial types have no JSON form here and fail the export.
 */
function coercions(schemaRows: { owner: string; key: string; types: string[] }[], owner: string): Record<string, SeedCoerce> | undefined {
  const out: Record<string, SeedCoerce> = {};
  for (const r of schemaRows) {
    if (r.owner !== owner) continue;
    const types = r.types.map((t) => t.replace(/\s+NOT NULL$/i, '').trim().toUpperCase());
    if (types.length === 0) continue;
    const vec = types.map((t) => /^VECTOR<\s*(\w+)[^>]*>\s*\((\d+)\)$/.exec(t));
    if (vec.every((m) => m)) {
      const dims = new Set(vec.map((m) => `${m![1]}/${m![2]}`));
      if (dims.size !== 1) throw new Error(`${owner}.${r.key} holds vectors of more than one shape: ${[...dims].join(', ')}`);
      out[r.key] = { vector: Number(vec[0]![2]), dtype: vec[0]![1]! };
      continue;
    }
    if (types.every((t) => t === 'FLOAT')) {
      out[r.key] = 'float';
      continue;
    }
    const bad = types.find((t) => !/^(STRING|INTEGER|FLOAT|BOOLEAN|LIST<\s*(STRING|INTEGER|BOOLEAN)[^>]*>)$/.test(t));
    if (bad) throw new Error(`${owner}.${r.key} has type ${bad}, which the seed cannot carry`);
  }
  return Object.keys(out).length ? out : undefined;
}

const unquote = (s: string) => s.replace(/^`|`$/g, '');

async function schema(engine: Engine): Promise<{ node: { owner: string; key: string; types: string[] }[]; rel: { owner: string; key: string; types: string[] }[] }> {
  const node: { owner: string; key: string; types: string[] }[] = [];
  for (const r of (await engine.query('CALL db.schema.nodeTypeProperties() YIELD nodeType, propertyName, propertyTypes RETURN nodeType, propertyName, propertyTypes')).rows) {
    if (r.propertyName == null) continue;
    for (const l of String(r.nodeType).split(':').map(unquote).filter(Boolean)) {
      node.push({ owner: l, key: String(r.propertyName), types: (r.propertyTypes as string[]) ?? [] });
    }
  }
  const rel: { owner: string; key: string; types: string[] }[] = [];
  for (const r of (await engine.query('CALL db.schema.relTypeProperties() YIELD relType, propertyName, propertyTypes RETURN relType, propertyName, propertyTypes')).rows) {
    if (r.propertyName == null) continue;
    rel.push({ owner: unquote(String(r.relType).replace(/^\[:?|\]$/g, '')), key: String(r.propertyName), types: (r.propertyTypes as string[]) ?? [] });
  }
  return { node, rel };
}

const CHUNK = 10_000;
const chunks = <T>(xs: T[], n = CHUNK): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
};
const cmp = (a: number, b: number) => a - b;
const stable = (v: unknown) => JSON.stringify(v);

/**
 * Reads a selection out of a store: the selected data nodes (by label and node_id) with every property, every
 * relationship between two selected nodes; with `ledger`, the whole walk ledger plus the data nodes its walks saw
 * or answered with; with `catalog`, the whole catalog. With `walkIds` the ledger is only those walks (their
 * steps, the routes they followed, what they saw and answered with). Rows are ordered by key, so the same store
 * always gives the same parts.
 */
export async function exportSeedParts(
  engine: Engine,
  selection: Map<string, Iterable<number>>,
  opts: { ledger?: boolean; catalog?: boolean; walkIds?: readonly string[] } = {},
): Promise<SeedParts> {
  const sel = new Map<string, Set<number>>();
  for (const [label, ids] of selection) {
    if (CATALOG_LABELS.has(label) || LEDGER_LABELS.has(label)) throw new Error(`${label} is not a data label`);
    sel.set(label, new Set(ids));
  }
  const allLabels = new Set((await engine.query('CALL db.labels() YIELD label RETURN label')).rows.map((r) => String(r.label)));
  const ledgerLabels = opts.ledger ? [...LEDGER_LABELS].filter((l) => allLabels.has(l)).sort() : [];
  const wholeLabels = [...ledgerLabels, ...(opts.catalog ? [...CATALOG_LABELS].filter((l) => allLabels.has(l)).sort() : [])];
  const isWhole = (l: string) => wholeLabels.includes(l);

  // With walkIds: the element ids of those walks, their steps and their routes; every other ledger node is left out.
  let allowed: Set<string> | null = null;
  if (opts.walkIds && ledgerLabels.length) {
    allowed = new Set<string>();
    for (const part of chunks([...opts.walkIds])) {
      const r = await engine.query(
        'MATCH (w:Walk) WHERE w.id IN $ids OPTIONAL MATCH (w)-[:STEP]->(s:Step) OPTIONAL MATCH (w)-[:FOLLOWED]->(r:Route) RETURN elementId(w) AS w, elementId(s) AS s, elementId(r) AS r',
        { ids: part },
      );
      for (const row of r.rows) for (const k of ['w', 's', 'r'] as const) if (row[k] != null) allowed.add(String(row[k]));
    }
    const found = new Set((await engine.query('MATCH (w:Walk) WHERE w.id IN $ids RETURN w.id AS id', { ids: [...opts.walkIds] })).rows.map((x) => String(x.id)));
    const missing = opts.walkIds.filter((id) => !found.has(id));
    if (missing.length) throw new Error(`walkIds not in the ledger: ${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ', ...' : ''}`);
  }
  const keep = (eid: string) => allowed === null || allowed.has(eid);

  // The data nodes the ledger points at belong to the slice too.
  for (const l of ledgerLabels) {
    const r = await engine.query(`MATCH (a:${quoteIdent(l)})-[]->(n) WHERE n.node_id IS NOT NULL RETURN DISTINCT elementId(a) AS a, labels(n) AS ls, n.node_id AS id`);
    for (const row of r.rows) {
      if (!keep(String(row.a))) continue;
      const p = primaryLabel(row.ls as string[]);
      if (p) (sel.get(p) ?? sel.set(p, new Set()).get(p)!).add(toNum(row.id as Num, 'node_id'));
    }
  }

  const sch = await schema(engine);
  const nodes: SeedNodeFile[] = [];
  const rels = new Map<string, SeedRelFile>();
  const relFile = (type: string, from: string, fromKey: string, to: string, toKey: string) => {
    const k = JSON.stringify([type, from, to]);
    let f = rels.get(k);
    if (!f) {
      f = { type, from, fromKey, to, toKey, rows: [] };
      const t = coercions(sch.rel, type);
      if (t) f.types = t;
      rels.set(k, f);
    }
    return f;
  };
  let cut = 0;

  // Every selected node once (a node with two labels may be selected under either), grouped by its label set.
  const seen = new Set<string>();
  const byPrimary = new Map<string, number[]>();
  const inSlice = new Set<string>(); // primary label + node_id
  const groups = new Map<string, { labels: string[]; rows: { id: number; p: Record<string, unknown> }[] }>();
  for (const label of [...sel.keys()].sort()) {
    const ids = [...sel.get(label)!].sort(cmp);
    for (const part of chunks(ids)) {
      const r = await engine.query(
        `UNWIND $ids AS id MATCH (n:${quoteIdent(label)} {node_id: id}) RETURN elementId(n) AS eid, n.node_id AS id, labels(n) AS ls, properties(n) AS p`,
        { ids: part },
      );
      if (r.rows.length !== part.length) {
        throw new Error(`${label}: ${part.length} node_ids selected, ${r.rows.length} nodes found; node_id must be present and unique`);
      }
      for (const row of r.rows) {
        const eid = String(row.eid);
        if (seen.has(eid)) continue;
        seen.add(eid);
        const ls = dataLabels(row.ls as string[]);
        const id = toNum(row.id as Num, 'node_id');
        const key = ls.join(':');
        const g = groups.get(key) ?? groups.set(key, { labels: ls, rows: [] }).get(key)!;
        g.rows.push({ id, p: row.p as Record<string, unknown> });
        (byPrimary.get(ls[0]!) ?? byPrimary.set(ls[0]!, []).get(ls[0]!)!).push(id);
        const k = `${ls[0]}\u0000${id}`;
        if (inSlice.has(k)) throw new Error(`two ${ls[0]} nodes have node_id ${id}; node_id must be unique per label`);
        inSlice.add(k);
      }
    }
  }
  for (const key of [...groups.keys()].sort()) {
    const g = groups.get(key)!;
    const types = g.labels.reduce<Record<string, SeedCoerce> | undefined>((acc, l) => {
      const t = coercions(sch.node, l);
      return t ? { ...(acc ?? {}), ...t } : acc;
    }, undefined);
    g.rows.sort((a, b) => a.id - b.id);
    nodes.push({
      label: g.labels[0]!,
      ...(g.labels.length > 1 ? { labels: g.labels } : {}),
      key: 'node_id',
      ...(types ? { types } : {}),
      rows: g.rows.map((x) => sortedProps(x.p, types, `${key} ${x.id}`)),
    });
  }

  // Outgoing relationships of every slice node, kept when the other end is in the slice too.
  for (const label of [...byPrimary.keys()].sort()) {
    for (const part of chunks(byPrimary.get(label)!.sort(cmp))) {
      const r = await engine.query(
        `UNWIND $ids AS id MATCH (a:${quoteIdent(label)} {node_id: id})-[r]->(b)\n` +
          'RETURN id AS s, type(r) AS t, labels(b) AS ls, b.node_id AS e, properties(r) AS p',
        { ids: part },
      );
      for (const row of r.rows) {
        const all = row.ls as string[];
        if (all.some((x) => !isDataLabel(x))) continue;
        const to = primaryLabel(all);
        if (!to || row.e == null || !inSlice.has(`${to}\u0000${toNum(row.e as Num, 'node_id')}`)) {
          cut++;
          continue;
        }
        const t = String(row.t);
        const f = relFile(t, label, 'node_id', to, 'node_id');
        const p = sortedProps(row.p, f.types, t);
        const s = toNum(row.s as Num, 'node_id');
        const e = toNum(row.e as Num, 'node_id');
        f.rows.push(Object.keys(p).length ? [s, e, p] : [s, e]);
      }
    }
  }

  // The ledger and the catalog: every node, keyed by its rank in a stable order; every relationship out of it.
  const sid = new Map<string, number>(); // elementId -> seed key
  if (wholeLabels.length) {
    const stepKey = new Map<string, string>();
    if (ledgerLabels.includes('Step')) {
      const r = await engine.query('MATCH (w:Walk)-[s:STEP]->(n:Step) RETURN elementId(n) AS eid, w.id AS wid, s.i AS i');
      for (const row of r.rows) stepKey.set(String(row.eid), `${String(row.wid)}\u0000${String(toNum(row.i as Num, 'STEP.i')).padStart(6, '0')}`);
    }
    for (const label of wholeLabels) {
      const types = coercions(sch.node, label);
      const r = await engine.query(`MATCH (n:${quoteIdent(label)}) RETURN elementId(n) AS eid, properties(n) AS p`);
      const items = r.rows.filter((row) => !LEDGER_LABELS.has(label) || keep(String(row.eid))).map((row) => {
        const p = sortedProps(row.p, types, label);
        const eid = String(row.eid);
        const key = label === 'Walk' ? String(p.id ?? '') : label === 'Route' ? String(p.signature ?? '') : (stepKey.get(eid) ?? '');
        return { eid, p, key, tie: stable(p) };
      });
      items.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.tie < b.tie ? -1 : a.tie > b.tie ? 1 : 0));
      items.forEach((it, i) => sid.set(it.eid, i));
      nodes.push({ label, key: SEED_KEY, ...(types ? { types } : {}), rows: items.map((it, i) => ({ ...it.p, [SEED_KEY]: i })) });
    }
    for (const label of wholeLabels) {
      const r = await engine.query(
        `MATCH (a:${quoteIdent(label)})-[r]->(b) RETURN elementId(a) AS a, type(r) AS t, labels(b) AS ls, elementId(b) AS b, b.node_id AS e, properties(r) AS p`,
      );
      for (const row of r.rows) {
        const all = row.ls as string[];
        const wholeTo = all.find(isWhole);
        const to = wholeTo ?? primaryLabel(all) ?? '';
        if (!sid.has(String(row.a)) || (wholeTo && !sid.has(String(row.b)))) continue; // a ledger node left out by walkIds
        const s = sid.get(String(row.a))!;
        const t = String(row.t);
        let e: number;
        let toKey: string;
        if (wholeTo) {
          e = sid.get(String(row.b))!;
          toKey = SEED_KEY;
        } else if (row.e != null && inSlice.has(`${to}\u0000${toNum(row.e as Num, 'node_id')}`)) {
          e = toNum(row.e as Num, 'node_id');
          toKey = 'node_id';
        } else {
          cut++;
          continue;
        }
        const f = relFile(t, label, SEED_KEY, to, toKey);
        const p = sortedProps(row.p, f.types, t);
        f.rows.push(Object.keys(p).length ? [s, e, p] : [s, e]);
      }
    }
  }

  const relFiles = [...rels.values()].sort((a, b) => a.type.localeCompare(b.type) || a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
  for (const f of relFiles) {
    f.rows.sort((x, y) => x[0] - y[0] || x[1] - y[1] || (stable(x[2] ?? {}) < stable(y[2] ?? {}) ? -1 : stable(x[2] ?? {}) > stable(y[2] ?? {}) ? 1 : 0));
  }
  return { nodes, rels: relFiles, cut };
}

/** File-name-safe, lower case. */
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'x';

export interface EncodedSeed {
  manifest: SeedManifest;
  files: { path: string; data: Uint8Array }[];
}

/**
 * Serialises parts into files of at most `fileRows` rows (one label or relationship triple per file) and their
 * manifest. `compress` is gzip (zlib.gzipSync under Node); the same parts always give the same bytes.
 */
export function encodeSeed(
  parts: SeedParts,
  compress: (json: string) => Uint8Array,
  opts: { fileRows?: number; source?: SeedManifest['source']; banner?: string; slice?: SeedManifest['slice'] } = {},
): EncodedSeed {
  const fileRows = opts.fileRows ?? 25_000;
  const files: { path: string; data: Uint8Array }[] = [];
  const entries: SeedFileEntry[] = [];
  const used = new Set<string>();
  const add = (base: string, kind: 'nodes' | 'rels', name: string, json: string, count: number) => {
    let path = `${base}.json.gz`;
    for (let i = 2; used.has(path); i++) path = `${base}-${i}.json.gz`;
    used.add(path);
    const data = compress(json);
    files.push({ path, data });
    entries.push({ path, kind, name, count, bytes: data.byteLength });
  };
  const labels: Record<string, number> = {};
  const relTypes: Record<string, number> = {};
  let nodes = 0;
  for (const n of parts.nodes) {
    const all = n.labels ?? [n.label];
    for (const l of all) labels[l] = (labels[l] ?? 0) + n.rows.length;
    nodes += n.rows.length;
    chunks(n.rows, fileRows).forEach((rows, i) => {
      add(`nodes-${slug(all.join('_'))}-${String(i).padStart(3, '0')}`, 'nodes', all.join(':'), JSON.stringify({ ...n, rows }), rows.length);
    });
  }
  for (const r of parts.rels) {
    relTypes[r.type] = (relTypes[r.type] ?? 0) + r.rows.length;
    chunks(r.rows, fileRows).forEach((rows, i) => {
      add(`rels-${slug(r.type)}-${slug(r.from)}-${slug(r.to)}-${String(i).padStart(3, '0')}`, 'rels', r.type, JSON.stringify({ ...r, rows }), rows.length);
    });
  }
  const manifest: SeedManifest = {
    format: SEED_FORMAT,
    nodes,
    rels: Object.values(relTypes).reduce((s, n) => s + n, 0),
    labels,
    relTypes,
    bytes: entries.reduce((s, e) => s + e.bytes, 0),
    ...(parts.nodes.some((n) => n.label === 'FerrataCatalog') ? { catalog: true } : {}),
    ...(opts.source ? { source: opts.source } : {}),
    ...(opts.banner ? { banner: opts.banner } : {}),
    ...(opts.slice ? { slice: opts.slice } : {}),
    files: entries,
  };
  return { manifest, files };
}

const isGzip = (b: Uint8Array) => b.length > 2 && b[0] === 0x1f && b[1] === 0x8b;

/** Gunzips when the bytes are gzip (a server may already have decoded them), then parses JSON. */
export async function parseSeedBytes(bytes: Uint8Array): Promise<unknown> {
  if (!isGzip(bytes)) return JSON.parse(new TextDecoder().decode(bytes));
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(bytes);
      c.close();
    },
  }).pipeThrough(new DecompressionStream('gzip'));
  return JSON.parse(await new Response(stream).text());
}

/** The manifest URL for a seed directory URL (or a manifest URL as is). */
export function manifestUrl(seedUrl: string, base?: string): string {
  const u = /\.json(\?.*)?$/.test(seedUrl) ? seedUrl : seedUrl.replace(/\/?$/, '/manifest.json');
  return new URL(u, base ?? (globalThis as { location?: { href: string } }).location?.href ?? 'file:///').href;
}
