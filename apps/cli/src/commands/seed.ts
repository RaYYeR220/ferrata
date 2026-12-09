// `ferrata seed`: cuts the browser slice out of the full store. Writes it twice: as the gzipped JSON seed the
// page loads into Relate WASM (apps/web/public/seed/), and as a directory store (stores/offshoreleaks-slice/).
//
// The slice is story-centred (see SLICE_RULE): every Intermediary and Other; the walk ledger and the nodes it
// points at; the story pins (Mossack Fonseca Panama with its companies, their officers and addresses; the Wintris
// path); then the top intermediaries by intermediary_of degree with their companies, officers and addresses, in
// rank order until the node cap. Relationships: every one whose two ends are in the slice. The slice's own catalog
// is computed natively here and shipped in the seed, so the page never builds one.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import {
  buildCatalog,
  Cursor,
  embed,
  ensureLedgerSchema,
  EXCLUDED_LABELS,
  FULLTEXT_DDL,
  loadCatalog,
  recordWalk,
  writeCatalog,
  type Engine,
} from '@ferrata/core';
import { openNative } from '@ferrata/engine-native';
import {
  encodeSeed,
  exportSeedParts,
  CATALOG_LABELS,
  LEDGER_LABELS,
  loadSeed,
  prepareSeeded,
  primaryLabel,
  quoteIdent,
  type SeedFile,
  type SeedManifest,
  type SeedParts,
} from '@ferrata/engine-wasm';
import { repoRoot } from '../ui/repo';

export const SEED_TOP = 300;
export const SEED_MAX_NODES = 120_000;
export const SEED_MAX_GZ_BYTES = 15_000_000;
export const SLICE_MAX_STORE_BYTES = 20_000_000;
/** The slice catalog's builtAt when the source store has no catalog to take it from. */
export const SEED_EPOCH = '1970-01-01T00:00:00.000Z';
/** Room kept under the node cap for the catalog nodes the seed carries (about 150 on the full slice). */
const CATALOG_RESERVE = 500;
const CATALOG_LABEL_SET: ReadonlySet<string> = CATALOG_LABELS;

export const SLICE_RULE =
  'S = (a) every Intermediary and Other; (b) every ledger node (Walk, Step, Route) and the data nodes their SAW/ANSWERED_WITH ' +
  'edges point at; (c) story pins: each pinned intermediary with all its intermediary_of Entities and those Entities\' officer_of ' +
  'Officers and registered_address Addresses, and each story-named node with its 1-hop neighbourhood; (d) then the top ' +
  'intermediaries by intermediary_of degree, each with its Entities and their Officers and Addresses, in rank order, ' +
  'stopping at the first that does not fit the node cap. Relationships: the induced subgraph (both ends in S).';

export interface StoryPins {
  /** Intermediaries (node_id) taken with their companies, officers and addresses. */
  intermediaries: number[];
  /** Nodes taken by exact name with their 1-hop neighbourhoods (every namesake). */
  names: string[];
}

/**
 * The story the browser slice must keep: the canonical walk from Mossack Fonseca (Panama), and the Wintris path.
 * "INTERCONSULT" is Wintris Inc.'s intermediary, named in full in the store (no node is named INTERCONSULT alone).
 */
export const STORY: StoryPins = {
  intermediaries: [11011863],
  names: ['WINTRIS INC.', 'LUXEMBOURG INTERNATIONAL CONSULTING S.A. (INTERCONSULT)', 'NORTHERN LIGHT FINANCE LTD.', 'MOSSACK FONSECA &CO. (B.V.I.) LTD.'],
};

const STORY_GOAL = 'Who are the officers of the shelf companies in the British Virgin Islands that Mossack Fonseca in Panama set up?';

export interface SeedOptions {
  /** The full store. Default <repo>/stores/offshoreleaks. Ignored when `engine` is given. */
  store?: string;
  /** A source engine the caller opened (tests). */
  engine?: Engine;
  /** The seed directory. Default <repo>/apps/web/public/seed. */
  out?: string;
  /** The slice directory store; null skips it. Default <repo>/stores/offshoreleaks-slice. */
  sliceStore?: string | null;
  /** Top intermediaries to consider. Default 300. */
  top?: number;
  /** Node cap; also the budget the top intermediaries fill. Default 120,000. */
  maxNodes?: number;
  story?: StoryPins;
  /** Keep only these ledger walks (ids) in the slice; default: the whole ledger. */
  walkIds?: string[];
  /** Also keep the walks pickWalks chooses on the source store. */
  pick?: PickWalks;
  /** Record the canonical story walk in the slice's ledger (fixed id and time, so the seed stays reproducible). */
  recordStory?: boolean;
  /** Run the story walk on the source and on the slice and fail when they differ. Default true. */
  checkStory?: boolean;
  maxGzBytes?: number;
  maxStoreBytes?: number;
  log?: (msg: string) => void;
}

export interface NodeRef {
  nodeId: number;
  label: string;
  name: string | null;
}

export interface TopRef {
  nodeId: number;
  name: string | null;
  degree: number;
}

export interface StoryResult {
  /** Mossack (Panama) -> intermediary_of -> Entity {BVI, Shelf company}: count. */
  canonical: number;
  /** ... <- officer_of - Officer: officer name and how many of those companies, most first. */
  officers: { name: string; companies: number }[];
}

export interface SliceSelection {
  /** Data nodes by label (the ledger's own nodes are not in it). */
  selection: Map<string, Set<number>>;
  /** Data nodes each step added: (a), (b), (c), (d). */
  counts: { base: number; ledger: number; story: number; top: number; total: number };
  /** Ledger nodes, which count against the cap too. */
  ledgerNodes: number;
  story: { intermediaries: NodeRef[]; named: NodeRef[] };
  /** The top intermediaries taken, in rank order. */
  top: TopRef[];
  /** The first top intermediary left out, and the slice size it would have made. */
  stoppedAt: (TopRef & { rank: number; wouldBe: number }) | null;
}

export interface SeedReport {
  nodes: number;
  rels: number;
  /** Gzipped bytes of the seed files, manifest included. */
  bytes: number;
  files: number;
  labels: Record<string, number>;
  relTypes: Record<string, number>;
  /** Relationships of slice nodes left out because the other end is not in the slice. */
  cut: number;
  counts: SliceSelection['counts'];
  story: SliceSelection['story'];
  top: TopRef[];
  stoppedAt: SliceSelection['stoppedAt'];
  banner: string;
  source: { nodes: number; rels: number };
  /** The story walk on the source store and on the slice (equal, or the export fails). */
  storyCheck: { source: StoryResult; slice: StoryResult } | null;
  out: string;
  sliceStore: string | null;
  storeBytes: number;
  ms: { open: number; select: number; export: number; catalog: number; slice: number };
}

/** A cap the slice broke. `ferrata seed` exits 1 on it. */
export class SeedCapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SeedCapError';
  }
}

/** The story is not in the store, or does not walk the same on the slice. `ferrata seed` exits 1 on it. */
export class SeedStoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SeedStoryError';
  }
}

const num = (v: unknown) => (typeof v === 'bigint' ? Number(v) : Number(v ?? 0));
const isData = (label: string) => !EXCLUDED_LABELS.has(label);
const CHUNK = 5000;
const slices = <T>(xs: T[], n = CHUNK) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

/** Data nodes keyed `label\0node_id` under their primary label. */
type Ids = Map<string, [string, number]>;
const ref = (label: string, id: number): [string, [string, number]] => [`${label}\u0000${id}`, [label, id]];

function collect(rows: Record<string, unknown>[], into: Ids = new Map()): Ids {
  for (const r of rows) {
    const l = primaryLabel(r.ls as string[]);
    if (l && r.id != null) into.set(...ref(l, num(r.id)));
  }
  return into;
}

/** An intermediary with its intermediary_of Entities, their officer_of Officers and registered_address Addresses. */
async function intermediaryGroup(engine: Engine, id: number): Promise<Ids> {
  const out: Ids = new Map([ref('Intermediary', id)]);
  const entities = collect(
    (await engine.query('MATCH (:Intermediary {node_id: $id})-[:intermediary_of]->(e) RETURN DISTINCT labels(e) AS ls, e.node_id AS id', { id })).rows,
  );
  for (const [k, v] of entities) out.set(k, v);
  const ids = [...entities.values()].filter(([l]) => l === 'Entity').map(([, n]) => n);
  for (const part of slices(ids)) {
    collect(
      (await engine.query('UNWIND $ids AS id MATCH (:Entity {node_id: id})<-[:officer_of]-(o) RETURN DISTINCT labels(o) AS ls, o.node_id AS id', { ids: part })).rows,
      out,
    );
    collect(
      (await engine.query('UNWIND $ids AS id MATCH (:Entity {node_id: id})-[:registered_address]->(a) RETURN DISTINCT labels(a) AS ls, a.node_id AS id', { ids: part })).rows,
      out,
    );
  }
  return out;
}

/** Labels that have a name property (the ones name lookups can use). */
async function namedLabels(engine: Engine): Promise<string[]> {
  const out = new Set<string>();
  for (const r of (await engine.query('CALL db.schema.nodeTypeProperties() YIELD nodeType, propertyName RETURN nodeType, propertyName')).rows) {
    if (r.propertyName !== 'name') continue;
    for (const l of String(r.nodeType).split(':').map((x) => x.replace(/^`|`$/g, '')).filter(Boolean)) if (isData(l)) out.add(l);
  }
  return [...out].sort();
}

/**
 * Every node named `name` (all namesakes): exact matches, or else matches ignoring case and surrounding spaces.
 * Fails with near names when there is none.
 */
async function byName(engine: Engine, labels: string[], name: string): Promise<NodeRef[]> {
  const lookup = async (where: string, params: Record<string, unknown>) => {
    const found = new Map<string, NodeRef>();
    for (const l of labels) {
      const r = await engine.query(`MATCH (n:${quoteIdent(l)}) WHERE ${where} RETURN labels(n) AS ls, n.node_id AS id, n.name AS name`, params);
      for (const row of r.rows) {
        const p = primaryLabel(row.ls as string[]);
        if (p && row.id != null) found.set(`${p}\u0000${num(row.id)}`, { nodeId: num(row.id), label: p, name: String(row.name) });
      }
    }
    return [...found.values()].sort((a, b) => a.nodeId - b.nodeId);
  };
  const exact = await lookup('n.name = $name', { name });
  if (exact.length) return exact;
  const loose = await lookup('toUpper(trim(n.name)) = $name', { name: name.trim().toUpperCase() });
  if (loose.length) return loose;
  const near: string[] = [];
  const prefix = (name.trim().split(/\s+/)[0] ?? name).toUpperCase();
  for (const l of labels) {
    const r = await engine.query(`MATCH (n:${quoteIdent(l)}) WHERE toUpper(n.name) STARTS WITH $p RETURN DISTINCT n.name AS name LIMIT 5`, { p: prefix });
    near.push(...r.rows.map((x) => `${l} ${JSON.stringify(x.name)}`));
  }
  throw new SeedStoryError(`story node ${JSON.stringify(name)} is not in the store${near.length ? `; near: ${near.slice(0, 12).join(', ')}` : ''}`);
}

/** Which data nodes the slice holds, step by step (see SLICE_RULE). */
export async function selectSlice(
  engine: Engine,
  o: { top?: number; maxNodes?: number; story?: StoryPins; walkIds?: string[] } = {},
): Promise<SliceSelection> {
  const topN = o.top ?? SEED_TOP;
  if (!Number.isInteger(topN) || topN < 0) throw new Error(`top must be a non-negative integer, got ${topN}`);
  const story = o.story ?? STORY;
  const all: Ids = new Map();
  const add = (ids: Ids) => {
    const before = all.size;
    for (const [k, v] of ids) all.set(k, v);
    return all.size - before;
  };

  // (a) Every Intermediary and Other.
  const base: Ids = new Map();
  for (const label of ['Intermediary', 'Other']) collect((await engine.query(`MATCH (n:${label}) RETURN labels(n) AS ls, n.node_id AS id`)).rows, base);
  const counts = { base: add(base), ledger: 0, story: 0, top: 0, total: 0 };

  // (b) The ledger's own nodes count against the cap; the data nodes it points at join the slice.
  const present = new Set((await engine.query('CALL db.labels() YIELD label RETURN label')).rows.map((r) => String(r.label)));
  let ledgerNodes = 0;
  const ledger: Ids = new Map();
  if (o.walkIds) {
    // Only the chosen walks: themselves, their steps and routes, and what they saw and answered with.
    const ids = { ids: o.walkIds };
    if (present.has('Walk')) {
      const c = (await engine.query('MATCH (w:Walk) WHERE w.id IN $ids OPTIONAL MATCH (w)-[:STEP]->(s:Step) RETURN count(DISTINCT w) AS w, count(DISTINCT s) AS s', ids)).rows[0];
      const r = (await engine.query('MATCH (w:Walk)-[:FOLLOWED]->(r:Route) WHERE w.id IN $ids RETURN count(DISTINCT r) AS r', ids)).rows[0];
      ledgerNodes = num(c?.w) + num(c?.s) + num(r?.r);
      for (const q of [
        'MATCH (w:Walk)-[:ANSWERED_WITH]->(n) WHERE w.id IN $ids AND n.node_id IS NOT NULL RETURN DISTINCT labels(n) AS ls, n.node_id AS id',
        'MATCH (w:Walk)-[:STEP]->(:Step)-[:SAW]->(n) WHERE w.id IN $ids AND n.node_id IS NOT NULL RETURN DISTINCT labels(n) AS ls, n.node_id AS id',
      ]) collect((await engine.query(q, ids)).rows, ledger);
    }
  } else {
    for (const l of [...LEDGER_LABELS].filter((x) => present.has(x))) {
      ledgerNodes += num((await engine.query(`MATCH (n:${quoteIdent(l)}) RETURN count(n) AS c`)).rows[0]?.c);
      collect((await engine.query(`MATCH (:${quoteIdent(l)})-->(n) WHERE n.node_id IS NOT NULL RETURN DISTINCT labels(n) AS ls, n.node_id AS id`)).rows, ledger);
    }
  }
  counts.ledger = add(ledger);

  // (c) The story pins.
  const pinned: NodeRef[] = [];
  for (const id of story.intermediaries) {
    const r = await engine.query('MATCH (i:Intermediary {node_id: $id}) RETURN i.name AS name', { id });
    if (!r.rows.length) throw new SeedStoryError(`story intermediary ${id} is not in the store`);
    pinned.push({ nodeId: id, label: 'Intermediary', name: r.rows[0]!.name == null ? null : String(r.rows[0]!.name) });
    counts.story += add(await intermediaryGroup(engine, id));
  }
  const labels = await namedLabels(engine);
  const named: NodeRef[] = [];
  for (const name of story.names) {
    for (const n of await byName(engine, labels, name)) {
      named.push(n);
      const hood: Ids = new Map([ref(n.label, n.nodeId)]);
      collect((await engine.query(`MATCH (:${quoteIdent(n.label)} {node_id: $id})--(m) RETURN DISTINCT labels(m) AS ls, m.node_id AS id`, { id: n.nodeId })).rows, hood);
      counts.story += add(hood);
    }
  }

  // (d) Top intermediaries with their groups, in rank order, while they fit.
  const top: TopRef[] = [];
  let stoppedAt: SliceSelection['stoppedAt'] = null;
  if (topN > 0) {
    const ranked = (
      await engine.query(
        'MATCH (i:Intermediary) WITH i, COUNT { (i)-[:intermediary_of]->() } AS d ORDER BY d DESC, i.node_id ASC LIMIT $top\n' +
          'RETURN i.node_id AS id, i.name AS name, d',
        { top: topN },
      )
    ).rows.map((r) => ({ nodeId: num(r.id), name: r.name == null ? null : String(r.name), degree: num(r.d) }));
    for (let k = 0; k < ranked.length; k++) {
      const c = ranked[k]!;
      const group = await intermediaryGroup(engine, c.nodeId);
      let fresh = 0;
      for (const key of group.keys()) if (!all.has(key)) fresh++;
      if (o.maxNodes !== undefined && all.size + fresh + ledgerNodes > o.maxNodes) {
        stoppedAt = { ...c, rank: k + 1, wouldBe: all.size + fresh + ledgerNodes };
        break;
      }
      counts.top += add(group);
      top.push(c);
    }
  }
  counts.total = all.size;

  const selection = new Map<string, Set<number>>();
  for (const [l, id] of all.values()) (selection.get(l) ?? selection.set(l, new Set()).get(l)!).add(id);
  return { selection, counts, ledgerNodes, story: { intermediaries: pinned, named }, top, stoppedAt };
}

export interface PickWalks {
  /** The eval run whose walks to pick from, e.g. eval-strong-F-v2: Walk.runId is that, or that + '.' + the question id (then Walk.questionId is empty). */
  runId: string;
  /** The run's results JSONL; only questions it marks correct qualify. */
  correctFile: string;
  /** The questions JSON ([{ id, question }]): the walk's goal when the ledger kept none (the MCP walker recorded '(unspecified)'). */
  questionsFile?: string;
  max: number;
  /** Walks of at most this many steps, none of them refused, with at least one hop. */
  maxSteps: number;
}

/** Correct, short, clean walks of one eval run, fewest steps first, then question id: the browser's readable replays. */
export async function pickWalks(engine: Engine, o: PickWalks): Promise<{ id: string; questionId: string; goal: string; storedGoal: string; steps: number }[]> {
  const question = new Map<string, string>();
  if (o.questionsFile) for (const q of JSON.parse(readFileSync(o.questionsFile, 'utf8')) as { id: string; question: string }[]) question.set(q.id, q.question);
  const correct = new Set<string>();
  for (const line of readFileSync(o.correctFile, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const c = JSON.parse(line) as { qid?: string; correct?: boolean };
    if (c.qid) c.correct === true ? correct.add(c.qid) : correct.delete(c.qid); // a resumed run appends: the last line wins
  }
  const rows = (
    await engine.query(
      `MATCH (w:Walk) WHERE (w.runId = $run OR w.runId STARTS WITH $dotted) AND w.outcome = 'answered' AND w.steps <= $max
       MATCH (w)-[:STEP]->(s:Step)
       WITH w, collect(s.op) AS ops, sum(CASE WHEN s.ok THEN 0 ELSE 1 END) AS bad
       WHERE bad = 0 AND 'hop' IN ops
       RETURN w.id AS id, coalesce(w.questionId, substring(w.runId, $skip)) AS q, w.goal AS goal, w.steps AS steps`,
      { run: o.runId, dotted: `${o.runId}.`, skip: o.runId.length + 1, max: o.maxSteps },
    )
  ).rows
    .map((r) => ({ id: String(r.id), questionId: String(r.q), goal: String(r.goal), storedGoal: String(r.goal), steps: num(r.steps) }))
    .map((w) => ({ ...w, goal: question.get(w.questionId) ?? w.goal }))
    .filter((w) => correct.has(w.questionId))
    .sort((a, b) => a.steps - b.steps || (a.questionId < b.questionId ? -1 : a.questionId > b.questionId ? 1 : 0));
  return rows.slice(0, o.max);
}

/** Fixed, so the same store and options give the same seed bytes. */
export const STORY_WALK_ID = 'w_story_canonical';

/**
 * Records the canonical story walk (the officers variant) into a writable engine's ledger, as a person's walk with
 * a fixed id and time, and no timings (a seed built twice must be the same bytes). Returns the walk id.
 */
export async function recordStoryWalk(engine: Engine, anchor = STORY.intermediaries[0]!): Promise<string> {
  const cat = (await loadCatalog(engine)) ?? (await buildCatalog(engine));
  const c = new Cursor(engine, cat, { goal: STORY_GOAL });
  for (const s of [
    () => c.focus(anchor),
    () => c.hop('intermediary_of', 'out', 'Entity'),
    () => c.filter('jurisdiction', '=', 'BVI'),
    () => c.filter('status', '=', 'Shelf company'),
    () => c.hop('officer_of', 'in', 'Officer'),
  ]) {
    const r = await s();
    if (!r.ok) throw new SeedStoryError(`story walk refused: ${r.refusal.message}`);
  }
  const a = await c.answer({ return: [{ v: 'o2', key: 'name' }, { v: 'e1', agg: 'count', distinct: true }], orderBy: [{ item: 1, desc: true }, { item: 0 }], limit: 10 });
  if (!a.ok) throw new SeedStoryError(`story answer refused: ${a.refusal.message}`);
  const st = c.state();
  let emb: Float32Array | undefined;
  try {
    emb = await embed(STORY_GOAL);
  } catch {
    emb = undefined; // no local model: the walk is still recorded, without a route
  }
  const { walkId } = await recordWalk(
    engine,
    { goal: STORY_GOAL, method: 'human', steps: st.steps.map((x) => ({ ...x, ms: 0 })), pattern: st.pattern, outcome: 'answered', cypher: a.result.cypher, params: a.result.params, ms: 0 },
    emb,
    { id: STORY_WALK_ID, startedAt: SEED_EPOCH },
  );
  return walkId;
}

/**
 * The story walk through the cursor: the canonical count (Mossack Fonseca Panama -> intermediary_of -> Entity BVI,
 * Shelf company), and the officers of those companies, most companies first.
 */
export async function storyWalk(engine: Engine, anchor = STORY.intermediaries[0]!): Promise<StoryResult> {
  const cat = (await loadCatalog(engine)) ?? (await buildCatalog(engine));
  const walk = async (extended: boolean) => {
    const c = new Cursor(engine, cat, { goal: STORY_GOAL });
    const steps = [
      () => c.focus(anchor),
      () => c.hop('intermediary_of', 'out', 'Entity'),
      () => c.filter('jurisdiction', '=', 'BVI'),
      () => c.filter('status', '=', 'Shelf company'),
      ...(extended ? [() => c.hop('officer_of', 'in', 'Officer')] : []),
    ];
    for (const s of steps) {
      const r = await s();
      if (!r.ok) throw new SeedStoryError(`story walk refused: ${r.refusal.message}`);
    }
    const a = await c.answer(
      extended
        ? { return: [{ v: 'o2', key: 'name' }, { v: 'e1', agg: 'count', distinct: true }], orderBy: [{ item: 1, desc: true }, { item: 0 }], limit: 10 }
        : { return: [{ v: 'e1', agg: 'count' }] },
    );
    if (!a.ok) throw new SeedStoryError(`story answer refused: ${a.refusal.message}`);
    return a.result.rows;
  };
  const canonical = num(Object.values((await walk(false))[0] ?? {})[0]);
  const officers = (await walk(true)).map((r) => {
    const [name, n] = Object.values(r);
    return { name: String(name), companies: num(n) };
  });
  return { canonical, officers };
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
const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const fmt = (n: number) => n.toLocaleString('en-US');

function attribution(m: SeedManifest, where: string): string {
  return `# Attribution: Offshore Leaks slice

${where} holds a slice of the **ICIJ Offshore Leaks Database**: ${fmt(m.nodes)} nodes and
${fmt(m.rels)} relationships, cut by \`ferrata seed\` from \`stores/offshoreleaks/\`
(${m.source ? `${fmt(m.source.nodes)} nodes, ${fmt(m.source.rels)} relationships` : 'the full store'}).
It is story-centred: every Intermediary and Other, the walk ledger, Mossack Fonseca (Panama) with its companies,
their officers and addresses, the Wintris path, then the intermediaries with the most companies, while a
120,000-node slice holds them. The rule is in \`slice\` of the seed's manifest.json.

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

/** Plain-JSON files (no gzip) for loading parts into a store in this process. */
function reader(parts: SeedParts): { manifest: SeedManifest; read: (p: string) => Promise<SeedFile> } {
  const enc = encodeSeed(parts, (s) => new TextEncoder().encode(s));
  const files = new Map(enc.files.map((f) => [f.path, f.data]));
  return { manifest: enc.manifest, read: async (p) => JSON.parse(new TextDecoder().decode(files.get(p))) as SeedFile };
}

const sameStory = (a: StoryResult, b: StoryResult) => JSON.stringify(a) === JSON.stringify(b);

/** Deletes `dir` only when it is a Relate store (has manifest.json) or empty; anything else is someone's data. */
function clearStoreDir(dir: string) {
  if (existsSync(dir)) {
    const entries = readdirSync(dir);
    if (entries.length && !existsSync(join(dir, 'manifest.json'))) {
      throw new Error(`refusing to replace ${dir}: it is neither empty nor a Relate store (no manifest.json)`);
    }
    rmSync(dir, { recursive: true, force: true });
  }
  mkdirSync(dir, { recursive: true });
}

/**
 * Cuts the slice and writes the seed (and the slice store). Throws SeedCapError or SeedStoryError before writing
 * anything when the slice is over the node or gzip cap, or the story walk differs between the source and the
 * slice; the store cap is checked once the store is built and cleaned.
 */
export async function exportSeed(o: SeedOptions = {}): Promise<SeedReport> {
  const log = o.log ?? ((m: string) => process.stderr.write(`ferrata seed: ${m}\n`));
  const repo = repoRoot();
  const out = resolve(o.out ?? join(repo, 'apps', 'web', 'public', 'seed'));
  const sliceStore = o.sliceStore === null ? null : resolve(o.sliceStore ?? join(repo, 'stores', 'offshoreleaks-slice'));
  const maxNodes = o.maxNodes ?? SEED_MAX_NODES;
  const maxGz = o.maxGzBytes ?? SEED_MAX_GZ_BYTES;
  const maxStore = o.maxStoreBytes ?? SLICE_MAX_STORE_BYTES;
  const topN = o.top ?? SEED_TOP;
  const story = o.story ?? STORY;
  const checkStory = o.checkStory ?? true;

  const t0 = performance.now();
  const owned = !o.engine;
  const source = o.engine ?? openNative(o.store ?? join(repo, 'stores', 'offshoreleaks'), { readOnly: true, timeoutMs: 30 * 60 * 1000 });
  try {
    await source.query('RETURN 1');
    const tOpen = performance.now();
    if (owned) log(`opened the source store read-only in ${secs(tOpen - t0)}`);

    const walkIds = o.walkIds || o.pick ? [...(o.walkIds ?? [])] : undefined;
    /** Walks whose stored goal is replaced by the question's text (in the slice only). */
    const regoal = new Map<string, string>();
    if (walkIds && o.pick) {
      for (const w of await pickWalks(source, o.pick)) {
        log(`walk ${w.id} ${w.questionId} (${w.steps} steps): ${w.goal.slice(0, 90)}`);
        walkIds.push(w.id);
        if (w.goal !== w.storedGoal) regoal.set(w.id, w.goal);
      }
    }
    if (walkIds && walkIds.length === 0 && !o.recordStory) throw new SeedStoryError('no walk chosen for the slice');
    const size = await sourceSize(source);
    const catalogBuiltAt = (await loadCatalog(source))?.builtAt ?? SEED_EPOCH;
    const sel = await selectSlice(source, { top: topN, maxNodes: maxNodes - CATALOG_RESERVE, story, ...(walkIds ? { walkIds } : {}) });
    const tSelect = performance.now();
    const c = sel.counts;
    log(
      `selected ${fmt(c.total)} data nodes in ${secs(tSelect - tOpen)}: (a) ${fmt(c.base)} Intermediary/Other, (b) ${fmt(c.ledger)} ledger targets ` +
        `+ ${fmt(sel.ledgerNodes)} ledger nodes, (c) ${fmt(c.story)} story, (d) ${fmt(c.top)} from the top ${sel.top.length} of ${topN}` +
        (sel.stoppedAt ? ` (#${sel.stoppedAt.rank} ${sel.stoppedAt.name}, ${fmt(sel.stoppedAt.degree)} companies, would make ${fmt(sel.stoppedAt.wouldBe)})` : ''),
    );
    // What must be in the slice (a, b, c) is over the cap.
    if (c.total + sel.ledgerNodes + CATALOG_RESERVE > maxNodes) {
      throw new SeedCapError(`slice has ${c.total + sel.ledgerNodes} nodes (+ the catalog) > ${maxNodes}`);
    }

    const storySource = checkStory ? await storyWalk(source, story.intermediaries[0]) : null;
    if (storySource) log(`story on the source: canonical ${storySource.canonical}; officers ${storySource.officers.slice(0, 3).map((x) => `${x.name} (${x.companies})`).join(', ')}`);

    const parts = await exportSeedParts(source, sel.selection, { ledger: true, ...(walkIds ? { walkIds } : {}) });
    const tExport = performance.now();
    log(`exported ${fmt(parts.nodes.reduce((s, n) => s + n.rows.length, 0))} nodes, ${fmt(parts.rels.reduce((s, r) => s + r.rows.length, 0))} relationships (${fmt(parts.cut)} cut at the edge) in ${secs(tExport - tSelect)}`);

    // The slice's own catalog, computed natively in memory, and the story walked on the slice.
    const mem = openNative(':memory:');
    let catalogParts: SeedParts;
    let dataParts = parts;
    let storySlice: StoryResult | null = null;
    try {
      const r = reader(parts);
      const { named } = await loadSeed(mem, r.manifest, r.read);
      await prepareSeeded(mem, { named, ledgerSchema: ensureLedgerSchema });
      // builtAt from the source store's catalog, not the clock: the same store gives byte-identical seed files.
      await writeCatalog(mem, { ...(await buildCatalog(mem)), builtAt: catalogBuiltAt });
      if (storySource) {
        storySlice = await storyWalk(mem, story.intermediaries[0]);
        if (!sameStory(storySource, storySlice)) {
          throw new SeedStoryError(`the story walks differently on the slice: source ${JSON.stringify(storySource)}, slice ${JSON.stringify(storySlice)}`);
        }
      }
      if (o.recordStory || regoal.size) {
        // The story walk joins the ledger in memory, and picked walks get their question as goal (and their route its
        // embedding); the whole slice is read back with it (the data is the same).
        for (const [id, goal] of regoal) {
          await mem.query('MATCH (w:Walk {id: $id}) SET w.goal = $goal', { id, goal });
          const emb = await embed(goal).catch(() => null);
          if (emb) await mem.query('MATCH (:Walk {id: $id})-[:FOLLOWED]->(r:Route) SET r.goal = $goal, r.goalEmbedding = vector($emb, 384, FLOAT32)', { id, goal, emb: Array.from(emb) });
        }
        if (o.recordStory) await recordStoryWalk(mem, story.intermediaries[0]);
        const all = await exportSeedParts(mem, sel.selection, { ledger: true, catalog: true });
        dataParts = { ...all, nodes: all.nodes.filter((n) => !CATALOG_LABEL_SET.has(n.label)), rels: all.rels.filter((r) => !CATALOG_LABEL_SET.has(r.from)) };
        catalogParts = { ...all, nodes: all.nodes.filter((n) => CATALOG_LABEL_SET.has(n.label)), rels: all.rels.filter((r) => CATALOG_LABEL_SET.has(r.from)) };
      } else {
        catalogParts = await exportSeedParts(mem, new Map(), { catalog: true });
      }
    } finally {
      await mem.close();
    }
    const tCatalog = performance.now();
    log(`slice catalog built natively in ${secs(tCatalog - tExport)}${storySlice ? '; the story walks the same on the slice' : ''}`);

    const dataNodes = c.total;
    const banner = `browser slice · story-centred ${fmt(dataNodes)} of ${fmt(size.nodes)} nodes`;
    const enc = encodeSeed(
      { nodes: [...dataParts.nodes, ...catalogParts.nodes], rels: [...dataParts.rels, ...catalogParts.rels], cut: dataParts.cut },
      (s) => gzipSync(s, { level: 9 }),
      {
        source: size,
        banner,
        slice: {
          rule: walkIds ? `${SLICE_RULE} Of the ledger, (b) keeps only the ${walkIds.length} chosen walks${o.recordStory ? ' and adds the canonical story walk' : ''}.` : SLICE_RULE,
          maxNodes,
          counts: { ...c, ledgerNodes: sel.ledgerNodes, catalogNodes: catalogParts.nodes.reduce((s, n) => s + n.rows.length, 0) },
          catalogBuiltAt,
          story: sel.story,
          topConsidered: topN,
          top: sel.top.map((t) => ({ nodeId: t.nodeId, degree: t.degree })),
          stoppedAt: sel.stoppedAt ? { rank: sel.stoppedAt.rank, nodeId: sel.stoppedAt.nodeId, degree: sel.stoppedAt.degree, wouldBe: sel.stoppedAt.wouldBe } : null,
          cut: dataParts.cut,
          ...(storySource ? { storyWalk: storySource } : {}),
        },
      },
    );
    const m = enc.manifest;
    if (m.nodes > maxNodes) throw new SeedCapError(`slice has ${m.nodes} nodes > ${maxNodes}`);
    const manifestJson = JSON.stringify(m, null, 2) + '\n';
    const total = m.bytes + Buffer.byteLength(manifestJson);
    if (total > maxGz) throw new SeedCapError(`seed is ${total} bytes gzipped > ${maxGz}`);
    log(`seed: ${fmt(m.nodes)} nodes, ${fmt(m.rels)} relationships, ${enc.files.length} files, ${mb(total)} gzipped`);

    // Replace the seed files, leaving anything else in the directory alone.
    mkdirSync(out, { recursive: true });
    for (const f of readdirSync(out)) if (SEED_FILE.test(f)) rmSync(join(out, f));
    for (const f of enc.files) writeFileSync(join(out, f.path), f.data);
    writeFileSync(join(out, 'manifest.json'), manifestJson);
    writeFileSync(join(out, 'ATTRIBUTION.md'), attribution(m, 'This directory'));
    log(`wrote ${out}`);

    let storeBytes = 0;
    if (sliceStore) {
      await writeSliceStore(sliceStore, m, enc.files, banner, log);
      storeBytes = dirBytes(sliceStore);
      log(`slice store ${sliceStore}: ${mb(storeBytes)}`);
      if (storeBytes > maxStore) throw new SeedCapError(`slice store is ${storeBytes} bytes > ${maxStore}`);
      if (storySource) {
        const check = openNative(sliceStore, { readOnly: true });
        try {
          const onStore = await storyWalk(check, story.intermediaries[0]);
          if (!sameStory(storySource, onStore)) throw new SeedStoryError(`the story walks differently on ${sliceStore}: ${JSON.stringify(onStore)}`);
        } finally {
          await check.close();
        }
      }
    }
    const tSlice = performance.now();
    return {
      nodes: m.nodes,
      rels: m.rels,
      bytes: total,
      files: enc.files.length,
      labels: m.labels,
      relTypes: m.relTypes,
      cut: dataParts.cut,
      counts: c,
      story: sel.story,
      top: sel.top,
      stoppedAt: sel.stoppedAt,
      banner,
      source: size,
      storyCheck: storySource && storySlice ? { source: storySource, slice: storySlice } : null,
      out,
      sliceStore,
      storeBytes,
      ms: {
        open: Math.round(tOpen - t0),
        select: Math.round(tSelect - tOpen),
        export: Math.round(tExport - tSelect),
        catalog: Math.round(tCatalog - tExport),
        slice: Math.round(tSlice - tCatalog),
      },
    };
  } finally {
    if (owned) await source.close();
  }
}

/**
 * Loads the final seed (catalog included) into a fresh directory store with the browser's loader, adds the indexes
 * a pulled store has (range, fulltext) and the ledger schema, checkpoints, then runs scripts/clean-store.mjs.
 */
async function writeSliceStore(
  dir: string,
  m: SeedManifest,
  files: { path: string; data: Uint8Array }[],
  banner: string,
  log: (s: string) => void,
) {
  const byPath = new Map(files.map((f) => [f.path, f.data]));
  clearStoreDir(dir);
  const t0 = performance.now();
  const engine = openNative(dir, { readOnly: false, timeoutMs: 30 * 60 * 1000 });
  try {
    const { named } = await loadSeed(engine, m, async (p) => {
      const data = byPath.get(p);
      if (!data) throw new Error(`seed file ${p} is missing`);
      return JSON.parse(gunzipSync(data).toString('utf8')) as SeedFile;
    });
    await prepareSeeded(engine, { named, fulltext: FULLTEXT_DDL, ledgerSchema: ensureLedgerSchema });
    log(`slice store loaded and indexed in ${secs(performance.now() - t0)}`);
  } finally {
    await engine.close(); // checkpoints the writer
  }
  writeFileSync(
    join(dir, 'slice.json'),
    JSON.stringify({ format: m.format, nodes: m.nodes, rels: m.rels, banner, source: m.source, slice: m.slice }, null, 2) + '\n',
  );
  writeFileSync(join(dir, 'ATTRIBUTION.md'), attribution(m, 'This directory store'));
  const clean = join(repoRoot(), 'scripts', 'clean-store.mjs');
  if (existsSync(clean)) {
    const r = spawnSync(process.execPath, [clean, dir], { encoding: 'utf8' });
    for (const line of `${r.stdout ?? ''}${r.stderr ?? ''}`.split('\n').filter(Boolean)) log(`  ${line}`);
    if (r.status !== 0) throw new Error(`clean-store failed on ${dir}`);
  }
}
