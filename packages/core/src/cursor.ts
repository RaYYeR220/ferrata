import { propOf, type Catalog, type PropInfo } from './catalog';
import { compile } from './compile';
import type { Engine, Row } from './engine';
import {
  buildMenu,
  byCount,
  degreeExpr,
  facetKeys,
  frontierScope,
  grouped,
  ident,
  isWholeLabel,
  num,
  relAlt,
  scanHint,
  SAMPLE_ABOVE,
  scalar,
  searchTerms,
  SIZE_CAP,
  type BuiltMenu,
  type HopOption,
  type Menu,
  type ValueCount,
} from './menu';
import { lastVar, varFor, type AnswerSpec, type Filter, type Op, type Pattern, type Scalar } from './pattern';
import { nameIndexFor, readyNameIndex, type NameIndex } from './name-index';
import { listValues, nearNames, nearValues, refuse, show, type Refusal, type Refused, type ValueSuggestion } from './refusal';

export type StepResult = { ok: true; menu: Menu } | { ok: false; refusal: Refusal };

export interface FindHit {
  nodeId: number;
  label: string;
  name: string;
  degree: number;
  props: Record<string, Scalar>;
}

export interface AnswerResult {
  cypher: string;
  params: Record<string, unknown>;
  columns: string[];
  rows: Row[];
  profile: { dbHits: number; ms: number } | null;
}

export interface StepRecord {
  i: number;
  op: string;
  args: unknown;
  ok: boolean;
  refusal?: Refusal['code'];
  frontier: number | null;
  menuSize: number;
  sawNodeIds: number[];
  ms: number;
}

export interface WalkState {
  goal: string;
  steps: StepRecord[];
  pattern: Pattern | null;
  cypher: string | null;
  frontier: number | null;
}

export interface CursorOptions {
  goal?: string;
  /** Sample frontier nodes per menu. Default 5. */
  samples?: number;
  /** Bound on JSON.stringify(menu).length. Default 6000. */
  maxMenuChars?: number;
  /** Frontiers larger than this are described from a sample of this many nodes, with catalog hops. Default 20000. */
  sampleAbove?: number;
  /** Frontier sizes are counted up to this (then `sizeCapped`). Default 100000, never below sampleAbove. */
  sizeCap?: number;
  /** A name index already built for this store (shared across cursors); otherwise one is built per engine on first find(). */
  names?: NameIndex;
  /** Start building the name index now, so goal-ranked samples and name hints are available from the first step. */
  eagerNames?: boolean;
}

export type FindResult = { ok: true; hits: FindHit[] } | Refused;
export type ConnectResult = { ok: true; paths: { nodes: FindHit[]; rels: string[] }[] } | Refused;
export type AnswerOutcome = { ok: true; result: AnswerResult } | Refused;

const OPS: readonly string[] = ['=', '<>', 'IN', 'CONTAINS', 'STARTS WITH', '>', '>=', '<', '<=', 'IS NULL', 'IS NOT NULL'];
const RANGE = new Set(['>', '>=', '<', '<=']);
const AGGS = ['count', 'collect', 'min', 'max', 'sum', 'avg'];
const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_PATH_HOPS = 6;
const MAX_PATHS = 3;
/** SHORTEST k over-fetch before keeping simple, distinct paths. */
const PATH_FETCH = 12;
/** Grounding reads on large frontiers: sibling matches, text scan rows, relationship-type edges. */
const SIBLING_ROWS = 2_000;
const TEXT_SCAN = 20_000;
const OWNER_SCAN = 50_000;
const APPROX_NOTE = ' (counts from a sample of the frontier)';
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
/** Question words that would only add noise to a goal-name match. */
const STOP = new Set(
  ('the and for with from that this these those are was were has have had did does how many much what which who whom whose ' +
    'where when why list find show give all any each every number count total names name their there its into than then ' +
    'company companies entity entities officer officers intermediary intermediaries address addresses return top most ' +
    'more less between connected linked set up people').split(' '),
);

const isScalar = (v: unknown): v is Scalar =>
  typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v));
const isId = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);

function plain(x: unknown): unknown {
  try {
    return JSON.parse(JSON.stringify(x ?? null));
  } catch {
    return String(x);
  }
}

function intOpt(v: unknown, dflt: number, lo: number, hi: number): number {
  return typeof v === 'number' && Number.isInteger(v) ? Math.min(hi, Math.max(lo, v)) : dflt;
}

/** '2006-01-10' -> '10-JAN-2006', the store's date-string format. */
function icijDate(s: string): string | null {
  const m = /^\s*(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\s*$/.exec(s);
  const mon = m ? MONTHS[Number(m[2]) - 1] : undefined;
  return m && mon ? `${m[3]!.padStart(2, '0')}-${mon}-${m[1]}` : null;
}

/** Column names of a compiled query, read off its RETURN line (aliases are plain identifiers). */
function returnAliases(cypher: string): string[] {
  const line = cypher.split('\n').find((l) => l.startsWith('RETURN ')) ?? '';
  return [...line.matchAll(/ AS ([A-Za-z_][A-Za-z0-9_]*)(?=, |$)/g)].map((m) => m[1]!);
}

function describeHops(hops: HopOption[], max = 8): string {
  if (!hops.length) return 'nothing';
  const shown = hops.slice(0, max).map((h) => `${h.type} ${h.dir} ${h.dir === 'out' ? 'to' : 'from'} ${h.label} (${h.nodes})`);
  return shown.join(', ') + (hops.length > max ? `, and ${hops.length - max} more` : '');
}

const hopSuggestion = (h: HopOption) => ({ type: h.type, dir: h.dir, label: h.label, nodes: h.nodes });

interface Frame {
  pattern: Pattern;
  menu: Menu;
  /** Full hop list of the frontier; the menu may show fewer. */
  hops: HopOption[];
  size: number;
}

/** What a filter applies to: the frontier node variable, or the last hop's relationship. */
interface Owner {
  kind: 'node' | 'rel';
  v: string;
  name: string;
  /** MATCH binding `x` to every node of the label / edge of the type. */
  all: string;
  fn: 'filter' | 'filterRel';
}

/**
 * A walk over the store. Each step is checked against what really exists and either accepted, with
 * the menu at the new frontier, or refused with a fix-it message and real alternatives. After every
 * accepted step `compile(pattern)` runs and its frontier is non-empty. Ops never throw for agent
 * mistakes; only engine failures propagate.
 */
export class Cursor {
  private readonly engine: Engine;
  private readonly cat: Catalog;
  private readonly goal: string;
  private readonly goalTerms: string[];
  private readonly samples: number;
  private readonly maxChars: number;
  private readonly sampleAbove: number;
  private readonly sizeCap: number;
  private readonly injectedNames: NameIndex | undefined;
  private cur: Frame | null = null;
  private history: Frame[] = [];
  private readonly steps: StepRecord[] = [];

  constructor(engine: Engine, catalog: Catalog, options?: CursorOptions | null) {
    const opts = options ?? {};
    this.engine = engine;
    this.cat = catalog;
    this.goal = typeof opts.goal === 'string' ? opts.goal : '';
    this.goalTerms = searchTerms(this.goal, 64)
      .filter((t) => t.length >= 3 && !STOP.has(t) && !/^\d+$/.test(t))
      .slice(0, 8);
    this.samples = intOpt(opts.samples, 5, 0, 20);
    this.maxChars = intOpt(opts.maxMenuChars, 6000, 500, 1_000_000);
    this.sampleAbove = intOpt(opts.sampleAbove, SAMPLE_ABOVE, 1, 10_000_000);
    this.sizeCap = Math.max(this.sampleAbove, intOpt(opts.sizeCap, SIZE_CAP, 1, 100_000_000));
    this.injectedNames = opts.names;
    // A failed eager build surfaces on the first find(); nothing else waits for it.
    if (opts.eagerNames) this.names().catch(() => undefined);
  }

  find(text: string, label?: string, limit = 10): Promise<FindResult> {
    return this.record('find', { text, label, limit }, () => this.doFind(text, label, limit));
  }

  start(label: string): Promise<StepResult> {
    return this.record('start', { label }, () => this.doStart(label));
  }

  focus(nodeId: number): Promise<StepResult> {
    return this.record('focus', { nodeId }, () => this.doFocus(nodeId));
  }

  look(): Promise<StepResult> {
    return this.record('look', {}, () => this.doLook());
  }

  filter(key: string, op: Op, value?: Scalar | Scalar[]): Promise<StepResult> {
    return this.record('filter', { key, op, value }, () => this.doFilter('node', key, op, value));
  }

  hop(type: string, dir: 'out' | 'in', label?: string): Promise<StepResult> {
    return this.record('hop', { type, dir, label }, () => this.doHop(type, dir, label));
  }

  filterRel(key: string, op: Op, value?: Scalar | Scalar[]): Promise<StepResult> {
    return this.record('filterRel', { key, op, value }, () => this.doFilter('rel', key, op, value));
  }

  back(): Promise<StepResult> {
    return this.record('back', {}, () => this.doBack());
  }

  connect(fromNodeId: number, toNodeId: number, opts?: { maxHops?: number; k?: number }): Promise<ConnectResult> {
    return this.record('connect', { fromNodeId, toNodeId, opts }, () => this.doConnect(fromNodeId, toNodeId, opts));
  }

  answer(spec: AnswerSpec): Promise<AnswerOutcome> {
    return this.record('answer', spec, () => this.doAnswer(spec));
  }

  state(): WalkState {
    const p = this.cur?.pattern ?? null;
    return {
      goal: this.goal,
      steps: this.steps.map((s) => ({ ...s, sawNodeIds: [...s.sawNodeIds] })),
      pattern: p ? structuredClone(p) : null,
      cypher: p ? compile(p).cypher : null,
      frontier: this.cur?.size ?? null,
    };
  }

  // ---------------------------------------------------------------- bookkeeping

  private async record<R>(op: string, args: unknown, fn: () => Promise<R>): Promise<R> {
    const t0 = performance.now();
    const out = await fn();
    const o = out as { ok: boolean; refusal?: Refusal; menu?: Menu; hits?: FindHit[]; paths?: { nodes: FindHit[] }[] };
    const saw = new Set<number>();
    if (o.ok && o.menu) {
      const focus = this.cur ? lastVar(this.cur.pattern).nodeId : undefined;
      if (focus !== undefined) saw.add(focus);
      for (const s of o.menu.samples.slice(0, 5)) saw.add(s.nodeId);
    }
    for (const h of o.hits ?? []) saw.add(h.nodeId);
    for (const p of o.paths ?? []) for (const n of p.nodes) saw.add(n.nodeId);
    const rec: StepRecord = {
      i: this.steps.length,
      op,
      args: plain(args),
      ok: o.ok,
      frontier: this.cur?.size ?? null,
      menuSize: o.ok && o.menu ? JSON.stringify(o.menu).length : 0,
      sawNodeIds: [...saw],
      ms: Math.round(performance.now() - t0),
    };
    if (!o.ok && o.refusal) rec.refusal = o.refusal.code;
    this.steps.push(rec);
    return out;
  }

  private menuFor(p: Pattern): Promise<BuiltMenu> {
    return buildMenu(this.engine, this.cat, p, {
      samples: this.samples,
      maxChars: this.maxChars,
      goalTerms: this.goalTerms,
      sampleAbove: this.sampleAbove,
      sizeCap: this.sizeCap,
      names: this.namesReady(),
    });
  }

  private accept(pattern: Pattern, built: BuiltMenu): StepResult {
    if (this.cur) this.history.push(this.cur);
    this.cur = { pattern, menu: built.menu, hops: built.hops, size: built.size };
    return { ok: true, menu: built.menu };
  }

  private hasLabel(label: string): boolean {
    return this.cat.labels.some((l) => l.name === label);
  }

  private noWalk(): Refused {
    return refuse(
      'no_walk',
      "no walk yet: start(label) or focus(nodeId) first (find(text) returns node ids). Labels: " +
        this.cat.labels.map((l) => `${l.name} (${l.count})`).join(', '),
      this.cat.labels.map((l) => ({ label: l.name, count: l.count })),
    );
  }

  private unknownLabel(label: string): Refused {
    const ranked = nearNames(label, this.cat.labels.map((l) => l.name));
    const sug = ranked.map((n) => ({ label: n, count: this.cat.labels.find((l) => l.name === n)!.count }));
    return refuse('unknown_label', `there is no label ${show(label)}. Labels: ${sug.map((s) => `${s.label} (${s.count})`).join(', ')}.`, sug);
  }

  private unknownKey(owner: Owner, key: string): Refused {
    const keys = this.cat.props.filter((q) => q.ownerKind === owner.kind && q.owner === owner.name);
    const what = owner.kind === 'node' ? owner.name : `the ${owner.name} relationship`;
    if (!keys.length) return refuse('unknown_key', `${what} has no properties to filter on.`);
    const ranked = nearNames(key, keys.map((k) => k.key)).slice(0, 12);
    const sug = ranked.map((k) => {
      const pi = keys.find((x) => x.key === k)!;
      return { key: k, kind: pi.kind, fill: Math.round(pi.fill * 100) / 100 };
    });
    return refuse('unknown_key', `${what} has no key ${show(key)}. Keys: ${ranked.join(', ')}.`, sug);
  }

  private nodeIdsHint(): string {
    return 'find(text) returns real node ids';
  }

  /** node_id -> catalog label, for the ids that exist. */
  private async labelsOf(ids: number[]): Promise<Map<number, string>> {
    const out = new Map<number, string>();
    if (!this.cat.labels.length) return out;
    const q = this.cat.labels
      .map((l) => `MATCH (n:${ident(l.name)}) WHERE n.node_id IN $ids RETURN n.node_id AS id, labels(n) AS ls`)
      .join('\nUNION ALL\n');
    for (const r of (await this.engine.query(q, { ids })).rows) {
      const ls = Array.isArray(r.ls) ? r.ls.map(String) : [];
      const l = ls.find((x) => this.hasLabel(x));
      if (l && !out.has(num(r.id))) out.set(num(r.id), l);
    }
    return out;
  }

  /** The process-wide name index for this store: built on first use (or at construction with `eagerNames`). */
  private names(): Promise<NameIndex> {
    return this.injectedNames ? Promise.resolve(this.injectedNames) : nameIndexFor(this.engine, this.cat.labels.map((l) => l.name)).promise;
  }

  /** The name index if it is already built; never starts a build (menus and refusals stay within budget). */
  private namesReady(): NameIndex | undefined {
    return this.injectedNames ?? readyNameIndex(this.engine);
  }

  /** Degree, labels and properties for node ids, one node_id-index lookup per label. */
  private async nodeDetails(matches: { nodeId: number; label: string }[]): Promise<Map<number, FindHit>> {
    const out = new Map<number, FindHit>();
    const byLabel = new Map<string, number[]>();
    for (const m of matches) byLabel.set(m.label, [...(byLabel.get(m.label) ?? []), m.nodeId]);
    for (const [label, ids] of byLabel) {
      if (!this.hasLabel(label)) continue;
      const r = await this.engine.query(
        `UNWIND $ids AS id\nMATCH (n:${ident(label)}) WHERE n.node_id = id\n` +
          `RETURN n.node_id AS nodeId, labels(n) AS labels, coalesce(n.name, n.address) AS name, ${degreeExpr(this.cat, 'n')} AS degree, properties(n) AS props`,
        { ids },
      );
      for (const row of r.rows) {
        const h = this.hit(row);
        if (!out.has(h.nodeId)) out.set(h.nodeId, { ...h, label });
      }
    }
    return out;
  }

  private hit(r: Row): FindHit {
    const labels = Array.isArray(r.labels) ? r.labels.map(String) : [];
    const label = labels.find((l) => this.hasLabel(l)) ?? labels[0] ?? '';
    return { nodeId: num(r.nodeId), label, name: r.name == null ? '' : String(r.name), degree: num(r.degree), props: this.keyProps(label, r.props) };
  }

  /** Up to 6 short, filled properties, by catalog fill; node_id and the name are already on the hit. */
  private keyProps(label: string, props: unknown): Record<string, Scalar> {
    const out: Record<string, Scalar> = {};
    if (!props || typeof props !== 'object') return out;
    const p = props as Record<string, unknown>;
    const nameKey = p.name != null ? 'name' : 'address';
    for (const pi of facetKeys(this.cat, label)) {
      if (pi.key === nameKey) continue;
      const v = scalar(p[pi.key]);
      if (!isScalar(v) || v === '') continue;
      out[pi.key] = typeof v === 'string' && v.length > 80 ? v.slice(0, 79) + '…' : v;
      if (Object.keys(out).length >= 6) break;
    }
    return out;
  }

  // ---------------------------------------------------------------- find / connect

  private async doFind(text: unknown, label: unknown, limit: unknown): Promise<FindResult> {
    if (typeof text !== 'string' || !text.trim()) return refuse('bad_args', "find needs some text, e.g. find('MOSSACK FONSECA')");
    if (text.length > 500) return refuse('bad_args', 'find text is limited to 500 characters');
    if (label != null && typeof label !== 'string') return refuse('bad_args', "label is a label name, e.g. find('MOSSACK', 'Intermediary')");
    if (typeof label === 'string' && !this.hasLabel(label)) return this.unknownLabel(label);
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 100) {
      return refuse('bad_args', 'limit is a whole number from 1 to 100');
    }
    const index = await this.names();
    // Exact namesakes all come back; other candidates are over-fetched so degree can order ties at the cut.
    const found = index.search(text, { label: typeof label === 'string' ? label : undefined, candidates: Math.min(200, limit * 2) });
    const details = await this.nodeDetails([...found.exact, ...found.ranked]);
    const exact = found.exact
      .map((m) => details.get(m.nodeId))
      .filter((h): h is FindHit => !!h)
      .sort((a, b) => b.degree - a.degree || a.nodeId - b.nodeId);
    const score = new Map(found.ranked.map((m) => [m.nodeId, m.score]));
    const ranked = found.ranked
      .map((m) => details.get(m.nodeId))
      .filter((h): h is FindHit => !!h)
      .sort((a, b) => score.get(b.nodeId)! - score.get(a.nodeId)! || b.degree - a.degree || a.nodeId - b.nodeId);
    return { ok: true, hits: [...exact, ...ranked.slice(0, Math.max(0, limit - exact.length))] };
  }

  private async doConnect(from: unknown, to: unknown, opts: unknown): Promise<ConnectResult> {
    if (!isId(from) || !isId(to)) return refuse('bad_args', `connect needs two node ids, e.g. connect(2001, 3001); ${this.nodeIdsHint()}`);
    if (from === to) return refuse('bad_args', 'connect needs two different nodes');
    const o = (opts ?? {}) as { maxHops?: unknown; k?: unknown };
    if (typeof o !== 'object') return refuse('bad_args', 'connect options are {maxHops?: 1..6, k?: 1..3}');
    const maxHops = o.maxHops ?? MAX_PATH_HOPS;
    const k = o.k ?? MAX_PATHS;
    if (!isId(maxHops) || maxHops < 1 || !isId(k) || k < 1) return refuse('bad_args', 'connect options are {maxHops?: 1..6, k?: 1..3}');
    const hops = Math.min(maxHops, MAX_PATH_HOPS);
    const want = Math.min(k, MAX_PATHS);
    const labels = await this.labelsOf([from, to]);
    for (const id of [from, to]) {
      if (!labels.has(id)) return refuse('not_in_frontier', `no node has node_id ${id}; ${this.nodeIdsHint()}`);
    }
    const alt = relAlt(this.cat);
    if (!alt) return { ok: true, paths: [] };
    // Undirected, bounded, no per-hop predicate (Relate #1340). The hop bound rejects a $param, so the
    // validated integer is inlined; labels and types come from the catalog. SHORTEST k returns trails, and
    // parallel edges make trails that revisit a node or repeat a node sequence: over-fetch, then keep simple,
    // distinct paths only.
    const r = await this.engine.query(
      `MATCH p = SHORTEST $k (a:${ident(labels.get(from)!)})-[${alt}*1..${hops}]-(b:${ident(labels.get(to)!)})\n` +
        `WHERE a.node_id = $from AND b.node_id = $to\n` +
        `RETURN [n IN nodes(p) | {nodeId: n.node_id, labels: labels(n), name: coalesce(n.name, n.address), ` +
        `degree: ${degreeExpr(this.cat, 'n')}, props: properties(n)}] AS ns, [r IN relationships(p) | type(r)] AS rels`,
      { k: Math.min(PATH_FETCH, want * 4), from, to },
    );
    const paths: { nodes: FindHit[]; rels: string[] }[] = [];
    const sequences = new Set<string>();
    for (const row of r.rows) {
      const nodes = (Array.isArray(row.ns) ? row.ns : []).map((n) => this.hit(n as Row));
      const ids = nodes.map((n) => n.nodeId);
      if (new Set(ids).size !== ids.length) continue;
      const seq = ids.join(',');
      if (sequences.has(seq)) continue;
      sequences.add(seq);
      paths.push({ nodes, rels: (Array.isArray(row.rels) ? row.rels : []).map(String) });
      if (paths.length >= want) break;
    }
    return { ok: true, paths };
  }

  // ---------------------------------------------------------------- walk steps

  private async doStart(label: unknown): Promise<StepResult> {
    if (typeof label !== 'string' || !label) return refuse('bad_args', "start needs a label, e.g. start('Entity')");
    if (!this.hasLabel(label)) return this.unknownLabel(label);
    const pattern: Pattern = { anchor: { v: varFor(label, 0), label, filters: [] }, hops: [] };
    const built = await this.menuFor(pattern);
    this.cur = null;
    this.history = [];
    return this.accept(pattern, built);
  }

  private async doFocus(nodeId: unknown): Promise<StepResult> {
    if (!isId(nodeId)) return refuse('bad_args', `focus needs a node id (an integer), e.g. focus(3001); ${this.nodeIdsHint()}`);
    if (!this.cur) {
      const label = (await this.labelsOf([nodeId])).get(nodeId);
      if (!label) return refuse('not_in_frontier', `no node has node_id ${nodeId}; ${this.nodeIdsHint()}`);
      const pattern: Pattern = { anchor: { v: varFor(label, 0), label, filters: [], nodeId }, hops: [] };
      const built = await this.menuFor(pattern);
      if (!built.size) return refuse('not_in_frontier', `node ${nodeId} cannot be walked from`);
      return this.accept(pattern, built);
    }
    const at = lastVar(this.cur.pattern);
    if (at.nodeId === nodeId) return { ok: true, menu: this.cur.menu };
    if (at.nodeId === undefined) {
      const candidate = structuredClone(this.cur.pattern);
      lastVar(candidate).nodeId = nodeId;
      const built = await this.menuFor(candidate);
      if (built.size > 0) return this.accept(candidate, built);
    }
    const label = (await this.labelsOf([nodeId])).get(nodeId);
    const what = label ? `node ${nodeId} (${label}) is not` : `no node has node_id ${nodeId}, so it is not`;
    const fix = label ? ` To walk from it, start(${show(label)}) then focus(${nodeId}).` : ` ${this.nodeIdsHint()}.`;
    return refuse(
      'not_in_frontier',
      `${what} one of the ${this.cur.size} ${at.label} nodes at ${at.v}. Focus a node from the samples, or back() first.${fix}`,
      this.cur.menu.samples,
    );
  }

  private async doLook(): Promise<StepResult> {
    if (!this.cur) return this.noWalk();
    const built = await this.menuFor(this.cur.pattern);
    this.cur = { ...this.cur, menu: built.menu, hops: built.hops, size: built.size };
    return { ok: true, menu: built.menu };
  }

  private async doBack(): Promise<StepResult> {
    if (!this.cur) return this.noWalk();
    const prev = this.history.pop();
    if (!prev) {
      const at = lastVar(this.cur.pattern);
      return refuse('no_walk', `nothing to undo: the walk is at its first step (${at.label} at ${at.v}). start(label) begins another walk.`);
    }
    this.cur = prev;
    return { ok: true, menu: prev.menu };
  }

  private async doHop(type: unknown, dir: unknown, label: unknown): Promise<StepResult> {
    if (!this.cur) return this.noWalk();
    if (typeof type !== 'string' || !type) return refuse('bad_args', "hop needs a relationship type, e.g. hop('officer_of', 'in')");
    if (dir !== 'out' && dir !== 'in') return refuse('bad_args', `dir is 'out' or 'in', not ${show(dir)}`);
    if (label != null && typeof label !== 'string') return refuse('bad_args', 'label is a label name');
    const target = typeof label === 'string' ? label : undefined;
    const p = this.cur.pattern;
    const at = lastVar(p);
    const here = this.cur.hops;
    const all = here.map(hopSuggestion);

    if (!this.cat.relTypes.some((t) => t.type === type)) {
      const order = nearNames(type, [...new Set(here.map((h) => h.type))]);
      return refuse(
        'unknown_rel',
        `there is no relationship type ${show(type)}. From ${at.label} you can hop: ${describeHops(here)}.`,
        order.flatMap((t) => all.filter((h) => h.type === t)),
      );
    }
    const ways = (d: 'out' | 'in') => this.cat.relTypes.filter((t) => t.type === type && (d === 'out' ? t.from === at.label : t.to === at.label));
    const end = (d: 'out' | 'in', t: { from: string; to: string }) => (d === 'out' ? t.to : t.from);
    const forward = ways(dir);
    if (!forward.length) {
      const other = dir === 'out' ? 'in' : 'out';
      const reverse = ways(other);
      if (reverse.length) {
        const ends = [...new Set(reverse.map((t) => end(other, t)))].join('/');
        const how = other === 'in' ? `points INTO ${at.label} (from ${ends})` : `points OUT of ${at.label} (to ${ends})`;
        return refuse(
          'wrong_direction',
          `${type} ${how}. From ${at.label} use dir='${other}': hop(${show(type)}, '${other}').`,
          all.filter((h) => h.type === type && h.dir === other),
        );
      }
      return refuse('unknown_rel', `${type} never touches ${at.label}. From ${at.label} you can hop: ${describeHops(here)}.`, all);
    }
    if (target !== undefined) {
      if (!this.hasLabel(target)) return this.unknownLabel(target);
      if (!forward.some((t) => end(dir, t) === target)) {
        const ends = [...new Set(forward.map((t) => end(dir, t)))].join('/');
        return refuse(
          'unknown_rel',
          `${type} ${dir} of ${at.label} ${dir === 'out' ? 'leads to' : 'comes from'} ${ends}, never ${target}.`,
          all.filter((h) => h.type === type && h.dir === dir),
        );
      }
    }
    const options = here.filter((h) => h.type === type && h.dir === dir && (target === undefined || h.label === target));
    if (!options.length) {
      return refuse(
        'empty_frontier',
        `no node in the current frontier (${this.cur.size} ${at.label}) has ${type} ${dir}${target ? ` ${dir === 'out' ? 'to' : 'from'} ${target}` : ''}, ` +
          `so the walk would be empty. Hops here: ${describeHops(here)}.`,
        all,
      );
    }
    if (target === undefined && options.length > 1) {
      return refuse(
        'bad_args',
        `${type} ${dir} of ${at.label} reaches ${options.map((o) => `${o.label} (${o.nodes})`).join(' and ')}; pass the label, ` +
          `e.g. hop(${show(type)}, '${dir}', ${show(options[0]!.label)}).`,
        options.map(hopSuggestion),
      );
    }
    const to = options[0]!.label;
    const depth = p.hops.length + 1;
    const v = varFor(to, depth);
    const candidate = structuredClone(p);
    candidate.hops.push({ r: v === `r${depth}` ? `rel${depth}` : `r${depth}`, type, dir, relFilters: [], target: { v, label: to, filters: [] } });
    const built = await this.menuFor(candidate);
    if (!built.size) return refuse('empty_frontier', `${type} ${dir} leads nowhere from this frontier. Hops here: ${describeHops(here)}.`, all);
    return this.accept(candidate, built);
  }

  // ---------------------------------------------------------------- filters

  private async doFilter(kind: 'node' | 'rel', key: unknown, op: unknown, value: unknown): Promise<StepResult> {
    if (!this.cur) return this.noWalk();
    const fn = kind === 'node' ? 'filter' : 'filterRel';
    if (typeof key !== 'string' || !key) return refuse('bad_args', `${fn} needs a key, e.g. ${fn}('jurisdiction', '=', 'BVI')`);
    if (typeof op !== 'string' || !OPS.includes(op)) return refuse('bad_args', `op is one of ${OPS.map((o) => `'${o}'`).join(', ')}; got ${show(op)}`);
    const p = this.cur.pattern;
    let owner: Owner;
    if (kind === 'node') {
      const at = lastVar(p);
      owner = { kind, v: at.v, name: at.label, all: `MATCH (x:${ident(at.label)})`, fn };
    } else {
      const h = p.hops.at(-1);
      if (!h) {
        return refuse('bad_args', `filterRel filters the relationship of the last hop, and this walk has not hopped yet; filter(...) filters ${lastVar(p).label} nodes`);
      }
      owner = { kind, v: h.r, name: h.type, all: `MATCH ()-[x:${ident(h.type)}]->()`, fn };
    }
    const prop = propOf(this.cat, kind, owner.name, key);
    if (!prop) return this.unknownKey(owner, key);

    const nullOp = op === 'IS NULL' || op === 'IS NOT NULL';
    if (nullOp && value != null) return refuse('bad_args', `${op} takes no value`);
    if (op === 'IN' && (!Array.isArray(value) || !value.length || value.length > 100 || !value.every(isScalar))) {
      return refuse('bad_args', `IN needs a non-empty list of values, e.g. ${fn}(${show(key)}, 'IN', ['A', 'B'])`);
    }
    if (!nullOp && op !== 'IN' && !isScalar(value)) {
      return refuse('bad_args', `${op} needs one value (text, number or boolean)${Array.isArray(value) ? "; use 'IN' for a list" : ''}`);
    }
    const vals: Scalar[] = nullOp ? [] : op === 'IN' ? [...new Set(value as Scalar[])] : [value as Scalar];
    const want = prop.kind === 'number' ? 'number' : prop.kind === 'bool' ? 'boolean' : 'string';
    const wrong = vals.find((v) => typeof v !== want);
    if (wrong !== undefined) {
      const eg = prop.top[0]?.value;
      return refuse('bad_args', `${key} holds ${want === 'string' ? 'text' : `${want}s`}; ${show(wrong)} is a ${typeof wrong}${eg !== undefined ? `. Example: ${show(eg)}` : ''}`);
    }
    if ((op === 'CONTAINS' || op === 'STARTS WITH') && want !== 'string') return refuse('bad_args', `${op} works on text; ${key} holds ${want}s`);
    if (RANGE.has(op) && want === 'boolean') return refuse('bad_args', `${key} is true/false; use '=' or '<>'`);
    if (RANGE.has(op) && prop.kind === 'date-string') {
      const eg = prop.top[0]?.value ?? '10-JAN-2006';
      return refuse(
        'bad_args',
        `${key} holds dates written like ${show(eg)}; ${op} on them compares letters, not dates. ` +
          `Use CONTAINS '-2006' for a year, or '=' for a day.`,
      );
    }

    const filter: Filter = nullOp ? { key, op: op as Op } : { key, op: op as Op, value: op === 'IN' ? vals : vals[0]! };
    // One value on a filtered frontier: a non-empty candidate proves it real there, so grounding runs only
    // when the candidate is empty (on a large frontier a presence scan alone costs over a second).
    const late = op === '=' && !(owner.kind === 'node' && isWholeLabel(p));
    if ((op === '=' || op === 'IN' || op === '<>') && !late) {
      const refused = await this.ground(p, owner, prop, vals, op);
      if (refused) return refused;
    }
    const candidate = structuredClone(p);
    if (kind === 'node') lastVar(candidate).filters.push(filter);
    else candidate.hops.at(-1)!.relFilters.push(filter);
    const built = await this.menuFor(candidate);
    if (!built.size) {
      const refused = late ? await this.ground(p, owner, prop, vals, op, true) : null;
      return refused ?? this.emptyAfter(p, owner, prop, filter);
    }
    return this.accept(candidate, built);
  }

  /** Values used with = / IN / <> must be real values in the current frontier. */
  private async ground(p: Pattern, owner: Owner, prop: PropInfo, vals: Scalar[], op: string, absent = false): Promise<Refused | null> {
    const whole = owner.kind === 'node' && isWholeLabel(p);
    const present = new Set<Scalar>();
    if (whole) {
      // The frontier IS the label: the catalog's enum tops hold its real values; the rest one equality lookup.
      let open = vals;
      if (grouped(prop.kind)) {
        for (const v of vals) if (prop.top.some((t) => t.value === v)) present.add(v);
        open = prop.top.length >= prop.distinct ? [] : vals.filter((v) => !present.has(v));
      }
      for (const v of (await this.countIn(p, owner, prop.key, open)).keys()) present.add(v);
      const invented = vals.find((v) => !present.has(v));
      if (invented !== undefined) return this.unknownValue(p, owner, prop, invented);
      return null;
    }
    // Label (type) first: a value that exists nowhere is refused without reading the frontier.
    const elsewhere = await this.ownerHas(owner, prop, vals);
    const invented = vals.find((v) => !elsewhere.has(v));
    if (invented !== undefined) return this.unknownValue(p, owner, prop, invented);
    // `absent`: the caller already found the frontier empty with these values.
    if (!absent) for (const v of await this.presentIn(p, owner, prop.key, vals)) present.add(v);
    const missing = vals.filter((v) => !present.has(v));
    if (!missing.length) return null;
    // Real values of the label/type, just not in this frontier.
    const here = await this.topHere(p, owner, prop, 6);
    const noun = owner.kind === 'node' ? `${owner.name} node` : `${owner.name} edge`;
    const values = here.list.length ? ` Values here: ${listValues(here.list)}${here.approx ? APPROX_NOTE : ''}.` : '';
    if (op === '=' || (op === 'IN' && !present.size)) {
      return refuse(
        'empty_frontier',
        `${show(missing[0])} is a real ${prop.key} of ${owner.name}, but no ${noun} in the current frontier has it, so the walk would be empty.${values}`,
        here.list,
      );
    }
    const why = op === '<>' ? 'so excluding it changes nothing' : 'drop it from the list';
    return refuse('unknown_value', `${show(missing[0])} is a real ${prop.key} of ${owner.name}, but no ${noun} in the current frontier has it; ${why}.${values}`, here.list);
  }

  /** The current frontier is too large to scan on every refusal: suggestions come from a sample of it. */
  private isLarge(): boolean {
    return (this.cur?.size ?? 0) >= this.sampleAbove;
  }

  /**
   * Rows of the frontier's owner bound as `x`, with an optional condition on it. Keys are catalog-checked
   * and written as static property access, so the condition can use a property index and no dynamic
   * lookup runs per row; DISTINCT only when hops can repeat a binding. A `limit` reads only that many rows,
   * with the anchor scanned when nothing is selective (a RANGE seek would materialize every match first).
   */
  private async scoped(p: Pattern, owner: Owner, cond: string | undefined, tail: string, extra: Record<string, unknown>, limit?: number): Promise<Row[]> {
    const hint = limit ? scanHint(this.cat, p, this.sampleAbove) : '';
    const { text, params } = frontierScope(p, owner.v, cond, limit, hint);
    return (await this.engine.query(`${text}\n${tail}`, { ...params, ...extra })).rows;
  }

  /** Which of `vals` the frontier holds; the statement stops as soon as every one has been seen. */
  private async presentIn(p: Pattern, owner: Owner, key: string, vals: Scalar[]): Promise<Set<Scalar>> {
    const k = ident(key);
    const { text, params } = frontierScope(p, owner.v, `${owner.v}.${k} IN $fvals`, undefined, scanHint(this.cat, p, this.sampleAbove));
    const r = await this.engine.query(`${text}\nRETURN DISTINCT x.${k} AS v\nLIMIT ${vals.length}`, { ...params, fvals: vals });
    return new Set(r.rows.map((x) => scalar(x.v)));
  }

  /** How many frontier nodes (edges) hold each of `vals`. */
  private async countIn(p: Pattern, owner: Owner, key: string, vals: Scalar[]): Promise<Map<Scalar, number>> {
    if (!vals.length) return new Map();
    const k = ident(key);
    const rows = await this.scoped(p, owner, `${owner.v}.${k} IN $fvals`, `RETURN x.${k} AS v, count(*) AS c`, { fvals: vals });
    return new Map(rows.map((r) => [scalar(r.v), num(r.c)]));
  }

  /**
   * Which of `vals` exist anywhere on the label (type): the catalog first; then for a label one statement
   * that stops once every value is seen (an index seek when the key is indexed); a relationship type has no
   * property index, so only its first OWNER_SCAN edges are read.
   */
  private async ownerHas(owner: Owner, prop: PropInfo, vals: Scalar[]): Promise<Set<Scalar>> {
    const known = new Set<Scalar>();
    if (grouped(prop.kind)) {
      for (const v of vals) if (prop.top.some((t) => t.value === v)) known.add(v);
      if (prop.top.length >= prop.distinct) return known;
    }
    const open = vals.filter((v) => !known.has(v));
    if (!open.length) return known;
    const k = ident(prop.key);
    const bound = owner.kind === 'rel' ? `\nWITH x LIMIT ${OWNER_SCAN}\nWITH x` : '';
    const r = await this.engine.query(`${owner.all}${bound}\nWHERE x.${k} IN $fvals\nRETURN DISTINCT x.${k} AS v\nLIMIT ${open.length}`, { fvals: open });
    for (const x of r.rows) known.add(scalar(x.v));
    return known;
  }

  /**
   * The frontier's most common values of the key, with counts: the catalog's real counts for a whole label;
   * a sample's counts for a large frontier (`approx`); exact counts otherwise.
   */
  private async topHere(p: Pattern, owner: Owner, prop: PropInfo, n: number): Promise<{ list: ValueSuggestion[]; approx: boolean }> {
    const whole = owner.kind === 'node' && isWholeLabel(p);
    let xs: ValueCount[];
    let approx = false;
    if (whole && grouped(prop.kind)) xs = prop.top.map((t) => ({ value: t.value, count: t.count }));
    else {
      approx = this.isLarge();
      const k = ident(prop.key);
      const group = `RETURN x.${k} AS v, count(*) AS c\nORDER BY c DESC, v ASC\nLIMIT ${n}`;
      // A large frontier: the first sampleAbove nodes, THEN the non-null filter (a sparse key would
      // otherwise read the whole frontier to find enough non-null rows).
      const rows = approx
        ? await this.scoped(p, owner, undefined, `WITH x WHERE x.${k} IS NOT NULL\n${group}`, {}, this.sampleAbove)
        : await this.scoped(p, owner, `${owner.v}.${k} IS NOT NULL`, group, {});
      xs = rows.map((r) => ({ value: scalar(r.v), count: num(r.c) }));
    }
    return { list: xs.sort(byCount).slice(0, n).map((x) => ({ key: prop.key, value: x.value, count: x.count })), approx };
  }

  /**
   * Frontier values containing the input, ignoring case; the case-insensitive equal one first. A whole label
   * is scanned in full (~0.9 s on 800k names); a large filtered frontier only for its first TEXT_SCAN rows.
   */
  private async textNear(p: Pattern, owner: Owner, key: string, input: string): Promise<ValueCount[]> {
    const lv = input.trim().toLowerCase();
    if (!lv) return [];
    const k = ident(key);
    const bounded = this.isLarge() && !(owner.kind === 'node' && isWholeLabel(p));
    const tail =
      `RETURN x.${k} AS v, count(*) AS c, toLower(trim(toString(x.${k}))) = $lv AS exact\n` + `ORDER BY exact DESC, c DESC, v ASC\nLIMIT 5`;
    const rows = bounded
      ? await this.scoped(p, owner, undefined, `WITH x WHERE toLower(toString(x.${k})) CONTAINS $lv\n${tail}`, { lv }, TEXT_SCAN)
      : await this.scoped(p, owner, `toLower(toString(${owner.v}.${k})) CONTAINS $lv`, tail, { lv });
    return rows.map((r) => ({ value: scalar(r.v), count: num(r.c) }));
  }

  /**
   * The input is a value of ANOTHER enum key of the same label (e.g. 'British Virgin Islands' is a
   * jurisdiction_description): which values of `prop` do those nodes have? Sibling keys are ranked by
   * name (jurisdiction_* for jurisdiction), then by how cleanly their matches map to one value, then by
   * matches, and only the best one is used, so a loosely related key (countries) cannot outvote it.
   * Known spellings (catalog tops) are matched by equality; on a large frontier only those, and the scan
   * stops after SIBLING_ROWS matching nodes, so no statement grows with the label.
   */
  private async siblings(p: Pattern, owner: Owner, prop: PropInfo, input: string): Promise<{ via: string; values: ValueCount[] } | null> {
    const lv = input.trim().toLowerCase();
    if (!lv) return null;
    const large = this.isLarge();
    const sibs = this.cat.props
      .filter((q) => q.ownerKind === owner.kind && q.owner === owner.name && q.key !== prop.key && q.kind === 'enum' && q.type.startsWith('STRING'))
      .map((q) => ({ key: q.key, spellings: q.top.filter((t) => String(t.value).trim().toLowerCase() === lv).map((t) => t.value), complete: q.top.length >= q.distinct }))
      .filter((q) => q.spellings.length || (!q.complete && !large));
    if (!sibs.length) return null;
    const k = ident(prop.key);
    const extra: Record<string, unknown> = { lv };
    const test = (q: (typeof sibs)[number], i: number, v: string) => {
      const col = `${v}.${ident(q.key)}`;
      if (!q.spellings.length) return `toLower(toString(${col})) = $lv`;
      extra[`sp${i}`] = q.spellings;
      return `${col} IN $sp${i}`;
    };
    const any = sibs.map((q, i) => test(q, i, owner.v)).join(' OR ');
    const which = sibs.map((q, i) => `CASE WHEN ${test(q, i, 'x')} THEN ${i} END`).join(', ');
    // Filter, then stop after SIBLING_ROWS matches: memory stays bounded whatever the frontier size (the
    // unbounded group over a whole label hit Relate's 256 MB value limit). Not sample-first: ICIJ nodes are
    // stored by leak, so the first rows of a label may hold no match at all.
    const rows = await this.scoped(
      p,
      owner,
      `${owner.v}.${k} IS NOT NULL AND (${any})`,
      `WITH x, [${which}] AS hit\nUNWIND [h IN hit WHERE h IS NOT NULL] AS si\nRETURN si, x.${k} AS v, count(*) AS c`,
      extra,
      SIBLING_ROWS,
    );
    const per = new Map<number, ValueCount[]>();
    for (const r of rows) {
      const i = num(r.si);
      per.set(i, [...(per.get(i) ?? []), { value: scalar(r.v), count: num(r.c) }]);
    }
    const ranked = [...per.entries()]
      .map(([i, values]) => {
        const total = values.reduce((a, x) => a + x.count, 0);
        const top = Math.max(...values.map((x) => x.count));
        const key = sibs[i]!.key;
        return { key, values: values.sort(byCount), named: key.startsWith(prop.key) ? 1 : 0, purity: top / total, total };
      })
      .sort((a, b) => b.named - a.named || b.purity - a.purity || b.total - a.total || a.key.localeCompare(b.key));
    const best = ranked[0];
    return best ? { via: best.key, values: best.values } : null;
  }

  /**
   * Names in the label that share the input's words (name index, only if already built), kept only if the
   * frontier has them, with frontier counts.
   */
  private async nameNear(p: Pattern, owner: Owner, key: string, input: string): Promise<ValueCount[]> {
    const index = this.namesReady();
    if (!index) return [];
    const found = index.search(input, { label: owner.name, candidates: 50 });
    const names = [...new Set([...found.exact, ...found.ranked].map((m) => m.name))];
    if (!names.length) return [];
    const here = await this.countIn(p, owner, key, names);
    return names.filter((v) => here.has(v)).slice(0, 5).map((v) => ({ value: v, count: here.get(v)! }));
  }

  /** The value exists nowhere on the label (type): refuse with the closest real values, each with its frontier count. */
  private async unknownValue(p: Pattern, owner: Owner, prop: PropInfo, input: Scalar): Promise<Refused> {
    const key = prop.key;
    const sug: ValueSuggestion[] = [];
    const add = (xs: ValueCount[]) => {
      for (const x of xs) if (!sug.some((s) => s.value === x.value)) sug.push({ key, value: x.value, count: x.count });
    };
    let note = '';
    let approx = false;
    if (grouped(prop.kind)) {
      const dist = await this.topHere(p, owner, prop, 400);
      approx = dist.approx;
      const near = nearValues(input, dist.list);
      add(near);
      const caseOnly = near.some((x) => String(x.value).trim().toLowerCase() === String(input).trim().toLowerCase());
      if (typeof input === 'string' && !caseOnly) {
        const sib = await this.siblings(p, owner, prop, input);
        if (sib) {
          // Counts are the frontier's, not the size of the sibling match.
          const counted = sib.values.map((x) => dist.list.find((d) => d.value === x.value) ?? x);
          note = ` ${show(input)} is a value of ${sib.via}; those ${owner.kind === 'node' ? 'nodes' : 'edges'} have ${key} ${sib.values
            .slice(0, 3)
            .map((x) => show(x.value))
            .join(', ')}.`;
          add(counted);
        }
      }
      if (!sug.length) add(dist.list.slice(0, 5));
    } else if (prop.kind === 'date-string' && typeof input === 'string') {
      const iso = icijDate(input);
      if (iso) add([...(await this.countIn(p, owner, key, [iso]))].map(([value, count]) => ({ value, count })));
      if (!sug.length) add(await this.textNear(p, owner, key, input));
      if (!sug.length) {
        const top = await this.topHere(p, owner, prop, 3);
        approx = top.approx;
        add(top.list);
      }
      note = ` ${key} is written DD-MON-YYYY, like ${show(sug[0]?.value ?? prop.top[0]?.value ?? '10-JAN-2006')}.`;
    } else if (typeof input === 'string') {
      // Names: the name index finds word-order and partial matches without scanning; other text by a ci scan.
      const named = owner.kind === 'node' && (key === 'name' || key === 'address') && !!this.namesReady();
      if (named) add(await this.nameNear(p, owner, key, input));
      if (!sug.length) add(await this.textNear(p, owner, key, input));
      if (!sug.length) {
        const top = await this.topHere(p, owner, prop, 3);
        approx = top.approx;
        add(top.list);
      }
    } else {
      const top = await this.topHere(p, owner, prop, 5);
      approx = top.approx;
      add(top.list);
    }
    const top = sug.slice(0, 6);
    const where = owner.kind === 'node' ? owner.name : `the ${owner.name} relationship`;
    const tryIt = top[0] ? ` Try ${owner.fn}(${show(key)}, '=', ${show(top[0].value)}).` : '';
    return refuse(
      'unknown_value',
      `${where} has no ${key} ${show(input)}.${note}${top.length ? ` Real values: ${listValues(top)}${approx ? APPROX_NOTE : ''}.` : ''}${tryIt}`,
      top,
    );
  }

  private async emptyAfter(p: Pattern, owner: Owner, prop: PropInfo, f: Filter): Promise<Refused> {
    let sug: ValueSuggestion[] = [];
    let hint = '';
    if ((f.op === 'CONTAINS' || f.op === 'STARTS WITH') && typeof f.value === 'string') {
      const named = owner.kind === 'node' && (prop.key === 'name' || prop.key === 'address') && !!this.namesReady();
      let near = named ? await this.nameNear(p, owner, prop.key, f.value) : [];
      if (!near.length) near = await this.textNear(p, owner, prop.key, f.value);
      sug = near.map((x) => ({ key: prop.key, ...x }));
      if (sug.length) hint = ` Matching is case-sensitive; real values: ${listValues(sug)}.`;
    }
    const noun = owner.kind === 'node' ? `${owner.name} node` : `${owner.name} edge`;
    const cond = `${prop.key} ${f.op}${f.value === undefined ? '' : ` ${show(f.value)}`}`;
    return refuse('empty_frontier', `no ${noun} in the current frontier (${this.cur?.size ?? 0}) has ${cond}, so the walk would be empty.${hint}`, sug);
  }

  // ---------------------------------------------------------------- answer

  private async doAnswer(spec: unknown): Promise<AnswerOutcome> {
    if (!this.cur) return this.noWalk();
    const p = this.cur.pattern;
    const vars = new Map<string, { kind: 'node' | 'rel'; name: string }>([[p.anchor.v, { kind: 'node', name: p.anchor.label }]]);
    for (const h of p.hops) {
      vars.set(h.r, { kind: 'rel', name: h.type });
      vars.set(h.target.v, { kind: 'node', name: h.target.label });
    }
    const varList = [...vars].map(([v, o]) => `${v} (${o.name})`).join(', ');
    const bad = (msg: string, sug: unknown[] = []) => refuse('bad_answer', msg, sug);
    const s = spec as { return?: unknown; distinct?: unknown; orderBy?: unknown; limit?: unknown } | null;
    if (!s || typeof s !== 'object' || !Array.isArray(s.return) || !s.return.length) {
      return bad(`answer needs a return list, e.g. {return: [{v: '${lastVar(p).v}', agg: 'count'}]}. Variables: ${varList}.`, [...vars.keys()]);
    }
    for (const [i, raw] of s.return.entries()) {
      const it = raw as { v?: unknown; key?: unknown; agg?: unknown; distinct?: unknown; as?: unknown } | null;
      if (!it || typeof it !== 'object' || typeof it.v !== 'string') return bad(`return[${i}] needs v, one of: ${varList}`, [...vars.keys()]);
      const o = vars.get(it.v);
      if (!o) return bad(`no variable ${show(it.v)} in this walk; variables: ${varList}.`, [...vars.keys()]);
      let pi: PropInfo | undefined;
      if (it.key !== undefined) {
        if (typeof it.key !== 'string') return bad(`return[${i}].key is a property name`);
        pi = propOf(this.cat, o.kind, o.name, it.key);
        if (!pi) {
          const keys = nearNames(it.key, this.cat.props.filter((q) => q.ownerKind === o.kind && q.owner === o.name).map((q) => q.key)).slice(0, 12);
          return bad(`${it.v} (${o.name}) has no key ${show(it.key)}; keys: ${keys.join(', ') || 'none'}.`, keys);
        }
      }
      if (it.agg !== undefined && (typeof it.agg !== 'string' || !AGGS.includes(it.agg))) return bad(`agg is one of ${AGGS.join(', ')}`);
      if ((it.agg === 'sum' || it.agg === 'avg') && pi?.kind !== 'number') return bad(`${it.agg} needs a numeric key; ${pi ? `${pi.key} is ${pi.kind}` : 'none given'}`);
      if ((it.agg === 'min' || it.agg === 'max') && !pi) return bad(`${it.agg} needs a key`);
      if (it.distinct !== undefined && typeof it.distinct !== 'boolean') return bad(`return[${i}].distinct is true or false`);
      if (it.as !== undefined && (typeof it.as !== 'string' || !IDENT.test(it.as))) return bad(`return[${i}].as is a plain name like n_entities`);
    }
    if (s.distinct !== undefined && typeof s.distinct !== 'boolean') return bad('distinct is true or false');
    if (s.orderBy !== undefined) {
      if (!Array.isArray(s.orderBy)) return bad('orderBy is a list like [{item: 0, desc: true}]');
      for (const ob of s.orderBy as { item?: unknown; desc?: unknown }[]) {
        if (!ob || !isId(ob.item) || ob.item < 0 || ob.item >= s.return.length) return bad(`orderBy item is an index into return, 0..${s.return.length - 1}`);
        if (ob.desc !== undefined && typeof ob.desc !== 'boolean') return bad('orderBy desc is true or false');
      }
    }
    if (s.limit !== undefined && (!isId(s.limit) || s.limit < 0)) return bad('limit is a whole number >= 0');
    let compiled: { cypher: string; params: Record<string, unknown> };
    try {
      compiled = compile(p, s as AnswerSpec);
    } catch (e) {
      return bad(String((e as Error).message));
    }
    let rows: Row[];
    let profile: AnswerResult['profile'] = null;
    if (this.engine.profile) {
      const r = await this.engine.profile(compiled.cypher, compiled.params);
      rows = r.rows;
      profile = { dbHits: r.dbHits, ms: r.ms };
    } else {
      rows = (await this.engine.query(compiled.cypher, compiled.params)).rows;
    }
    return { ok: true, result: { cypher: compiled.cypher, params: compiled.params, columns: returnAliases(compiled.cypher), rows, profile } };
  }
}
