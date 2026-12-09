import { propOf, type Catalog, type PropInfo, type PropKind } from './catalog';
import { compile, frontierCypher, stagedExact, stagedFrontierCypher } from './compile';
import { isTimeoutError, isValueLimitError, type Engine, type Row } from './engine';
import { nameTokens, type NameIndex } from './name-index';
import { lastVar, type NodeVar, type Pattern, type Scalar } from './pattern';

export interface ValueCount {
  value: Scalar;
  count: number;
}

/**
 * One way out of the frontier. `nodes` = frontier nodes that have this hop, `edges` = edges taken.
 * `approx` marks a whole label or a sampled (large) frontier: the option and both counts come from the
 * catalog's edge count for the label (an upper bound), and the hop may still turn out empty (refused).
 */
export interface HopOption {
  type: string;
  dir: 'out' | 'in';
  label: string;
  nodes: number;
  edges: number;
  relProps: { key: string; top: ValueCount[] }[];
  approx?: true;
}

/**
 * `fill`: the share of frontier nodes holding a non-empty value (never shown as 0 when any node holds one).
 * A filtered menu computed over a sample says so once, in Menu.sampled, not per key.
 */
export interface PropFacet {
  key: string;
  fill: number;
  kind: PropKind;
  top?: ValueCount[];
  examples?: Scalar[];
}

export interface Menu {
  /** `sizeCapped`: the frontier has more than `size` nodes; counting stopped there. */
  at: { v: string; label: string; size: number; sizeCapped?: true };
  hops: HopOption[];
  props: PropFacet[];
  samples: { nodeId: number; name: string | null; degree: number }[];
  cypher: string;
  /** Present when facets and samples were computed over the first `used` of `of` frontier nodes. */
  sampled?: { of: number; used: number };
  /** Keys of the label no frontier node holds (read off every node; not set when `sampled`). */
  absent?: string[];
  /** On a `sampled` frontier: keys of the label no node of the sample holds (the other nodes may). */
  notInSample?: string[];
  /** Present when some keys are listed without values: how to get a key's real values. */
  values?: string;
}

export interface MenuOptions {
  samples: number;
  maxChars: number;
  /** Lower-case goal words; rank samples by name match. */
  goalTerms: string[];
  /** Frontiers larger than this get facets and samples from a sample of this many nodes, and catalog hops. */
  sampleAbove: number;
  /** Frontier sizes are counted up to this; beyond it the menu says `sizeCapped`. */
  sizeCap: number;
  /** A built name index: ranks an unfiltered label's samples by the goal's words. */
  names?: NameIndex;
  /** The walk this one extends was read hop by hop (its paths multiply): read this one so too. */
  staged?: boolean;
}

/**
 * On the 2M-node store a 5,000-node sample's facets take ~0.2 s and a 20,000-node one's ~0.45 s per pass;
 * three passes must fit look()'s 1.5 s, so the sample is 5,000 and degrees are ranked over 2,000.
 */
export const SAMPLE_ABOVE = 5_000;
export const DEGREE_SAMPLE = 2_000;
/** A capped count of a 100k+ hop frontier cost ~0.9 s on the full store, 20k ~0.26 s. */
export const SIZE_CAP = 20_000;

/**
 * `menu` is what the agent sees (fitted to maxChars); `hops` is the full list steps are checked against.
 * `staged`: the walk's paths multiply, so its frontier is read hop by hop (`frontierBase(p, true)`).
 */
export interface BuiltMenu {
  menu: Menu;
  hops: HopOption[];
  size: number;
  staged?: true;
}

/**
 * Keys beyond this many (by fill) are listed without examples (text) or ranges (numbers, dates); every key of the
 * label is always listed, and enum/bool keys keep their top values while the menu has room.
 */
export const MAX_PROPS = 12;
/** Keys ranked beyond MAX_PROPS keep this many top values (the refusal of a guessed value lists them all). */
export const MAX_TOP_LOW = 3;
/** The menu's note for keys listed without values: the existing refusal returns a key's real values. */
export const VALUES_NOTE = "Keys without values here: filter(key, '=', a guess) is refused with the real ones.";
export const MAX_TOP = 8;
const MAX_REL_KEYS = 3;

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Labels, types and keys come from the catalog only; quote anything that is not a plain identifier. */
export function ident(name: string): string {
  return IDENT.test(name) ? name : '`' + name.replace(/`/g, '``') + '`';
}

export const num = (v: unknown): number => (typeof v === 'bigint' ? Number(v) : typeof v === 'number' ? v : Number(v ?? 0));
export const scalar = (v: unknown): Scalar => (typeof v === 'bigint' ? Number(v) : (v as Scalar));
const round = (x: number) => Math.round(x * 100) / 100;
export const grouped = (k: PropKind) => k === 'enum' || k === 'bool';

function cmpValue(a: Scalar, b: Scalar): number {
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
}

export const byCount = (a: ValueCount, b: ValueCount) => b.count - a.count || cmpValue(a.value, b.value);

/** `:a|b|c` over the catalog's data relationship types, so ledger and catalog edges never match. */
export function relAlt(cat: Catalog): string {
  const types = [...new Set(cat.relTypes.map((t) => t.type))].sort();
  return types.length ? ':' + types.map(ident).join('|') : '';
}

/** Data-edge degree of node variable `v`. */
export function degreeExpr(cat: Catalog, v: string): string {
  const alt = relAlt(cat);
  return alt ? `COUNT { (${v})-[${alt}]-() }` : '0';
}

/** The walk stands on a whole label: no filter, no focus, no hop. Menus for it never scan. */
export function isWholeLabel(p: Pattern): boolean {
  return p.hops.length === 0 && p.anchor.filters.length === 0 && p.anchor.nodeId === undefined;
}

/**
 * The compiled MATCH/WHERE of the pattern without its RETURN, plus its params (named p0, p1, ...).
 * `staged`: the same frontier deduplicated hop by hop (`stagedFrontierCypher`, for a walk whose paths
 * multiply); then only the last node and the last hop's relationship are bound, and the text ends in a WHERE.
 */
export function frontierBase(p: Pattern, staged = false): { base: string; params: Record<string, unknown> } {
  const { cypher, params } = staged ? stagedFrontierCypher(p) : frontierCypher(p);
  return { base: cypher.slice(0, cypher.lastIndexOf('\nRETURN ')), params };
}

/**
 * Multi-hop walks: the menu's first pass reads at most this many paths. Fewer distinct frontier nodes than
 * the sample in them, with paths left over, means the paths multiply (hubs): the frontier is then built hop
 * by hop. 50,000 paths take ~0.4-0.5 s on the full store (Relate's LIMIT reads its rows in full).
 */
export const PATH_ROWS = 50_000;

/** More than `n` rows match the MATCH/WHERE `base` (reads at most n + 1 of them, no DISTINCT). */
export async function morePaths(engine: Engine, base: string, params: Record<string, unknown>, n: number): Promise<boolean> {
  const r = await engine.query(`${base}\nWITH 1 AS x LIMIT ${n + 1}\nRETURN count(*) AS c`, params);
  return num(r.rows[0]?.c ?? 0) > n;
}

/**
 * The pattern's MATCH/WHERE with an extra condition on the owner variable, then `WITH <v> AS x`.
 * DISTINCT only when hops can repeat a binding; without hops the anchor rows are already distinct,
 * and the condition stays in the MATCH's WHERE where a property index can serve it.
 */
export function frontierScope(
  p: Pattern,
  v: string,
  cond?: string,
  limit?: number,
  hint = '',
  staged = false,
): { text: string; params: Record<string, unknown> } {
  const { base: plain, params } = frontierBase(p, staged);
  const base = withHint(plain, hint);
  const where = !cond ? base : base.includes('\nWHERE ') ? `${base} AND (${cond})` : `${base}\nWHERE ${cond}`;
  return { text: `${where}\nWITH ${p.hops.length ? 'DISTINCT ' : ''}${v} AS x${limit ? ` LIMIT ${limit}` : ''}`, params };
}

/** Puts a planner hint (`USING SCAN v:L`) right after the MATCH pattern, before its WHERE. */
export function withHint(base: string, hint: string): string {
  return hint ? base.replace(/^(MATCH [^\n]*)/, `$1\n${hint}`) : base;
}

/**
 * Every node key of the label, by fill, node_id excluded (samples carry it). A menu lists them all: a key cut
 * from the list (say, to the 12 best-filled) is a key the agent cannot know exists.
 */
export function facetKeys(cat: Catalog, label: string): PropInfo[] {
  return cat.props
    .filter((p) => p.ownerKind === 'node' && p.owner === label && p.key !== 'node_id')
    .sort((a, b) => b.fill - a.fill || a.key.localeCompare(b.key));
}

/** A share shown to two decimals, never 0 when anything is there. */
export const shareOf = (n: number, of: number): number => (n > 0 && of > 0 ? Math.max(0.01, Math.round((n / of) * 100) / 100) : 0);

/**
 * Keys by fill. Among equals: a key with one value here (a filter on it changes nothing) after the keys that
 * split the frontier, then by fill over the whole label, then fewer distinct values first (the better filter).
 */
function byRank(info: Map<string, PropInfo>) {
  const one = (f: PropFacet) => Number(f.top?.length === 1);
  return (a: PropFacet, b: PropFacet) => {
    const [x, y] = [info.get(a.key), info.get(b.key)];
    return b.fill - a.fill || one(a) - one(b) || (y?.fill ?? 0) - (x?.fill ?? 0) || (x?.distinct ?? 0) - (y?.distinct ?? 0) || a.key.localeCompare(b.key);
  };
}

/**
 * Value previews by rank (keys sorted by byRank): the first MAX_PROPS keys keep their top values, examples (text)
 * and range (numbers, dates); the others keep MAX_TOP_LOW top values (enum/bool) and no examples or range.
 */
function preview(props: PropFacet[]): PropFacet[] {
  props.forEach((f, i) => {
    if (i < MAX_PROPS) return;
    delete f.examples;
    if (f.top) f.top = f.top.slice(0, MAX_TOP_LOW);
  });
  return props;
}

/** The note on keys listed without values, when there are any. */
function withValuesNote(m: Menu): Menu {
  delete m.values;
  if (m.props.some((f) => !f.top?.length && !f.examples?.length)) m.values = VALUES_NOTE;
  return m;
}

function relFacetKeys(cat: Catalog, type: string): PropInfo[] {
  return cat.props
    .filter((p) => p.ownerKind === 'rel' && p.owner === type && grouped(p.kind))
    // A key with one value everywhere (sourceID on a single-leak slice) tells the agent nothing.
    .sort((a, b) => Number(b.distinct > 1) - Number(a.distinct > 1) || b.fill - a.fill || a.key.localeCompare(b.key))
    .slice(0, MAX_REL_KEYS);
}

export function tripleExists(cat: Catalog, type: string, dir: 'out' | 'in', from: string, to: string): boolean {
  return cat.relTypes.some((t) => t.type === type && (dir === 'out' ? t.from === from && t.to === to : t.from === to && t.to === from));
}

function sortHops(hops: HopOption[]): HopOption[] {
  return hops.sort(
    (a, b) => b.nodes - a.nodes || b.edges - a.edges || a.type.localeCompare(b.type) || a.dir.localeCompare(b.dir) || a.label.localeCompare(b.label),
  );
}

function catalogFacet(pi: PropInfo): PropFacet {
  const f: PropFacet = { key: pi.key, fill: pi.fill > 0 ? Math.max(0.01, round(pi.fill)) : 0, kind: pi.kind };
  if (grouped(pi.kind)) f.top = pi.top.slice(0, MAX_TOP).map((t) => ({ value: t.value, count: t.count }));
  else f.examples = pi.top.slice(0, 3).map((t) => t.value);
  return f;
}

function catalogHops(cat: Catalog, label: string): HopOption[] {
  const relProps = (type: string) =>
    relFacetKeys(cat, type).map((pi) => ({ key: pi.key, top: pi.top.slice(0, MAX_TOP).map((t) => ({ value: t.value, count: t.count })) }));
  const out: HopOption[] = [];
  for (const t of cat.relTypes) {
    if (t.from === label) out.push({ type: t.type, dir: 'out', label: t.to, nodes: t.count, edges: t.count, relProps: relProps(t.type), approx: true });
    if (t.to === label) out.push({ type: t.type, dir: 'in', label: t.from, nodes: t.count, edges: t.count, relProps: relProps(t.type), approx: true });
  }
  return sortHops(out);
}

/** Distinct lower-case words of `text`, cut as the name index cuts them (letter/digit runs, CJK per character). */
export function searchTerms(text: string, max = 16): string[] {
  return [...new Set(nameTokens(text))].slice(0, max);
}

const sampleRow = (r: Row) => ({ nodeId: num(r.id), name: r.name == null ? null : String(r.name), degree: num(r.d) });

/**
 * Unfiltered label: hops, facets and samples from the catalog (zero queries). With a goal and a built name
 * index, samples are the label's names sharing the goal's words (one node_id-index lookup for degrees).
 */
async function wholeLabelMenu(engine: Engine, cat: Catalog, p: Pattern, o: MenuOptions): Promise<BuiltMenu> {
  const at = lastVar(p);
  const size = cat.labels.find((l) => l.name === at.label)?.count ?? 0;
  const hops = catalogHops(cat, at.label);
  const info = new Map(facetKeys(cat, at.label).map((pi) => [pi.key, pi]));
  const props = preview([...info.values()].map(catalogFacet).sort(byRank(info)));
  const label = ident(at.label);
  const deg = degreeExpr(cat, 'n');
  let samples: Menu['samples'] = [];
  if (o.samples > 0) {
    if (o.goalTerms.length && o.names) {
      const found = o.names.search(o.goalTerms.join(' '), { label: at.label, candidates: 30 });
      const cands = [...found.exact.slice(0, 30), ...found.ranked];
      if (cands.length) {
        const score = new Map(cands.map((c) => [c.nodeId, c.score]));
        const r = await engine.query(
          `UNWIND $ids AS id\nMATCH (n:${label}) WHERE n.node_id = id\nRETURN n.node_id AS id, coalesce(n.name, n.address) AS name, ${deg} AS d`,
          { ids: cands.map((c) => c.nodeId) },
        );
        samples = r.rows
          .map(sampleRow)
          .sort((a, b) => (score.get(b.nodeId) ?? 0) - (score.get(a.nodeId) ?? 0) || b.degree - a.degree || a.nodeId - b.nodeId)
          .slice(0, o.samples);
      }
    }
    const known = cat.samples?.[at.label];
    if (!samples.length && known) samples = known.slice(0, o.samples).map((x) => ({ ...x }));
    if (!samples.length && !known) {
      // A catalog built before samples existed: a plain LIMIT (still no aggregate, but a label scan start).
      const r = await engine.query(`MATCH (n:${label})\nRETURN n.node_id AS id, coalesce(n.name, n.address) AS name, ${deg} AS d\nLIMIT ${o.samples}`);
      samples = r.rows.map(sampleRow);
    }
  }
  const menu: Menu = { at: { v: at.v, label: at.label, size }, hops, props, samples, cypher: compile(p).cypher };
  return { menu: fitMenu(menu, o.maxChars), hops, size };
}

/**
 * Rows one node variable can bind, estimated from its own filters and the catalog's value counts
 * (enum/bool tops hold real counts; other kinds use fill / distinct).
 */
export function estimateNodes(cat: Catalog, n: NodeVar): number {
  if (n.nodeId !== undefined) return 1;
  const total = cat.labels.find((l) => l.name === n.label)?.count ?? 0;
  let est = total;
  for (const f of n.filters) {
    const pi = propOf(cat, 'node', n.label, f.key);
    if (!pi) continue;
    let e = total;
    if (f.op === '=' || f.op === 'IN') {
      const vals = f.op === 'IN' && Array.isArray(f.value) ? f.value : [f.value as Scalar];
      const avg = (pi.fill * total) / Math.max(1, pi.distinct);
      e = 0;
      for (const v of vals) {
        if (!grouped(pi.kind)) e += avg;
        else {
          const t = pi.top.find((x) => x.value === v);
          if (t) e += t.count;
          else if (pi.top.length < pi.distinct) {
            const rest = pi.fill * total - pi.top.reduce((a, x) => a + x.count, 0);
            e += Math.max(0, rest) / Math.max(1, pi.distinct - pi.top.length);
          }
        }
      }
    } else if (f.op === 'IS NOT NULL') e = pi.fill * total;
    else if (f.op === 'IS NULL') e = (1 - pi.fill) * total;
    est = Math.min(est, e);
  }
  return est;
}

/**
 * Every filter of the walk is an `=`, which the engine pushes into the scan/expand so a LIMIT stops it
 * early. Any other predicate runs as a separate filter that reads every row before LIMIT applies.
 */
export function pushedDown(p: Pattern): boolean {
  const filters = [p.anchor, ...p.hops.map((h) => h.target)].flatMap((v) => v.filters).concat(p.hops.flatMap((h) => h.relFilters));
  return filters.every((f) => f.op === '=');
}

/**
 * `USING SCAN` for the anchor when no node of the pattern is selective. Relate 1.5.0's RANGE index seek
 * materializes every match before a LIMIT applies (165k rows, ~1.1 s for Entity.jurisdiction = 'BVI' on the
 * full store, per statement), while a label scan stops at the sample's LIMIT (~0.2 s). With any selective
 * filter (or a focus) the planner's own choice stays.
 */
export function scanHint(cat: Catalog, p: Pattern, sample: number): string {
  const vars = [p.anchor, ...p.hops.map((h) => h.target)];
  // Without early exit a scan would just add a whole-label pass (1.7 s vs 0.8 s for an IN on the full store).
  if (!pushedDown(p)) return '';
  if (vars.some((v) => (v.filters.length || v.nodeId !== undefined) && estimateNodes(cat, v) <= sample)) return '';
  if (estimateNodes(cat, p.anchor) < sample) return '';
  return `USING SCAN ${p.anchor.v}:${ident(p.anchor.label)}`;
}

/** The frontier size straight from the catalog: an anchor-only walk with one = / IN filter on an enum key. */
export function catalogSize(cat: Catalog, p: Pattern): number | undefined {
  const a = p.anchor;
  if (p.hops.length || a.nodeId !== undefined || a.filters.length !== 1) return undefined;
  const f = a.filters[0]!;
  if (f.op !== '=' && f.op !== 'IN') return undefined;
  const pi = propOf(cat, 'node', a.label, f.key);
  if (!pi || !grouped(pi.kind)) return undefined;
  let n = 0;
  for (const v of new Set(f.op === 'IN' && Array.isArray(f.value) ? f.value : [f.value as Scalar])) {
    const t = pi.top.find((x) => x.value === v);
    if (t) n += t.count;
    else if (pi.top.length < pi.distinct) return undefined;
  }
  return n;
}

/**
 * Filtered frontier, three queries (a multi-hop walk can add two: a path check, then the frontier re-read hop by
 * hop when its paths multiply):
 *  1. size and node facets over the first `sampleAbove` frontier nodes, with static property access only:
 *     count() per key for fill, min/max for number and date keys, collect() of enum/bool values (text values
 *     never enter a grouping; their examples come from the catalog);
 *  2. small frontier: exact hops with rel facets; large one: its size, counted up to `sizeCap` (hops then
 *     come from the catalog, marked approx);
 *  3. samples, goal-name matches first, then by degree, over the same node sample.
 */
async function filteredMenu(engine: Engine, cat: Catalog, p: Pattern, o: MenuOptions): Promise<BuiltMenu> {
  const at = lastVar(p);
  const multi = p.hops.length >= 2;
  const distinct = p.hops.length ? 'DISTINCT ' : '';
  const keys = facetKeys(cat, at.label);
  const col = (k: PropInfo) => `n.${ident(k.key)}`;
  const ranged = (k: PropInfo) => k.kind === 'number' || k.kind === 'date-string';
  // An empty string is no value: it does not count towards fill (it stays a value a filter can use).
  const filledBy = (k: PropInfo) => (k.type.startsWith('STRING') ? `count(CASE WHEN ${col(k)} <> '' THEN 1 END)` : `count(${col(k)})`);
  const scalars = ['size', ...keys.map((_, i) => `f${i}`), ...keys.flatMap((k, i) => (ranged(k) ? [`lo${i}`, `hi${i}`] : []))];
  const aggs = [
    'count(*) AS size',
    ...keys.map((k, i) => `${filledBy(k)} AS f${i}`),
    ...keys.flatMap((k, i) => (ranged(k) ? [`min(${col(k)}) AS lo${i}`, `max(${col(k)}) AS hi${i}`] : [])),
    ...keys.flatMap((k, i) => (grouped(k.kind) ? [`collect(${col(k)}) AS g${i}`] : [])),
    'collect(n.node_id) AS ids',
  ];
  const lists = keys.flatMap((k, i) => (grouped(k.kind) ? [i] : []));
  // gs[0] is a sentinel so the row survives when there are no enum values at all; it alone carries the
  // sample's node ids, so the later passes seek them by node_id instead of re-running the pattern (a
  // frontier only a scan can find, e.g. name CONTAINS, would otherwise be scanned three times).
  // A multi-hop walk's single MATCH is read for at most PATH_ROWS paths.
  const pass = async (staged: boolean, whole = false) => {
    const { base: plain, params } = frontierBase(p, staged);
    const base = withHint(plain, staged ? '' : scanHint(cat, p, o.sampleAbove));
    const paths = multi && !staged && !whole ? `\nWITH ${at.v} LIMIT ${PATH_ROWS}` : '';
    const q1 = await engine.query(
      `${base}${paths}\nWITH ${distinct}${at.v} AS n LIMIT ${o.sampleAbove}\nWITH ${aggs.join(', ')}\n` +
        `WITH ${scalars.join(', ')}, ids, [[true]${lists.map((i) => `, g${i}`).join('')}] AS gs\n` +
        `UNWIND range(0, size(gs) - 1) AS gi\nUNWIND gs[gi] AS v\n` +
        `RETURN ${scalars.join(', ')}, gi, v, count(*) AS c, CASE WHEN gi = 0 THEN ids END AS ids`,
      params,
    );
    return { base, params, q1 };
  };
  // Hop by hop. A stage that groups more nodes than the engine allows in one value (a whole label's first
  // hop, ~700k officers) falls back to the single MATCH read in full.
  const hopByHop = async () => {
    try {
      return { staged: true, ...(await pass(true)) };
    } catch (e) {
      if (!isValueLimitError(e)) throw e;
      return { staged: false, ...(await pass(false, true)) };
    }
  };
  // The walk this one extends was read hop by hop: so is this one.
  const inherit = multi && !!o.staged && stagedExact(p);
  let { staged, base, params, q1 } = inherit ? await hopByHop() : { staged: false, ...(await pass(false)) };
  // Fewer frontier nodes than the sample among the first PATH_ROWS paths: either every path was read (exact),
  // or the paths multiply through hubs and DISTINCT over them would time out or hit the 256 MB value limit.
  // Then the frontier is built hop by hop, the same nodes (`stagedExact`); a walk that could reuse one edge
  // at two hops apart keeps the first PATH_ROWS paths' nodes as a lower bound.
  let partial = false;
  const first = num(q1.rows[0]?.size ?? 0);
  if (multi && !inherit && first > 0 && first < o.sampleAbove && (await morePaths(engine, base, params, PATH_ROWS))) {
    if (stagedExact(p)) ({ staged, base, params, q1 } = await hopByHop());
    else partial = true;
  }
  const head = q1.rows[0] ?? {};
  const seen = num(head.size ?? 0);
  const idCol = q1.rows.find((r) => num(r.gi) === 0)?.ids;
  // Every sampled node has a node_id (the data model's identity): seek them by the node_id index.
  const ids = Array.isArray(idCol) && idCol.length === seen ? idCol.map(num) : undefined;
  const byIds = `UNWIND $ids AS id\nMATCH (n:${ident(at.label)}) WHERE n.node_id = id`;
  const cypher = compile(p).cypher;
  if (seen === 0) {
    return { menu: { at: { v: at.v, label: at.label, size: 0 }, hops: [], props: [], samples: [], cypher }, hops: [], size: 0 };
  }

  let size = seen;
  let capped = partial;
  const known = seen >= o.sampleAbove ? catalogSize(cat, p) : undefined;
  if (known !== undefined) size = known;
  else if (seen >= o.sampleAbove && !pushedDown(p)) {
    // No early exit for this walk's filters: a capped count would be a second full pass. The sample's
    // size is the honest lower bound.
    capped = true;
  } else if (seen >= o.sampleAbove) {
    // The sample filled within PATH_ROWS paths, so counting on usually stops early too (a LIMIT ahead of the
    // DISTINCT would cost more: Relate's LIMIT reads its rows in full). Should the paths multiply past the
    // sample after all, the engine's refusal leaves the sample's size as the lower bound.
    try {
      const r = await engine.query(`${base}\nWITH ${distinct}${at.v} AS n LIMIT ${o.sizeCap + 1}\nRETURN count(*) AS c`, params);
      const n = num(r.rows[0]?.c ?? 0);
      capped = n > o.sizeCap;
      size = capped ? o.sizeCap : n;
    } catch (e) {
      if (!multi || (!isTimeoutError(e) && !isValueLimitError(e))) throw e;
      capped = true;
    }
  }
  const sampled = capped || size > seen;

  // Every key of the label: by fill on the frontier, the ones no frontier node holds in one `absent` list
  // (`notInSample` when only the sample was read).
  const props: PropFacet[] = [];
  const absent: string[] = [];
  for (const [i, pi] of keys.entries()) {
    const filled = num(head[`f${i}`] ?? 0);
    if (!filled) {
      absent.push(pi.key);
      continue;
    }
    const f: PropFacet = { key: pi.key, fill: shareOf(filled, seen), kind: pi.kind };
    if (grouped(pi.kind)) {
      const gi = lists.indexOf(i) + 1;
      f.top = q1.rows
        .filter((r) => num(r.gi) === gi)
        .map((r) => ({ value: scalar(r.v), count: num(r.c) }))
        .sort(byCount)
        .slice(0, MAX_TOP);
    } else if (ranged(pi)) f.examples = [...new Set([scalar(head[`lo${i}`]), scalar(head[`hi${i}`])])];
    else f.examples = pi.top.slice(0, 3).map((t) => t.value);
    props.push(f);
  }
  props.sort(byRank(new Map(keys.map((k) => [k.key, k]))));
  preview(props);

  // Once the sample is full the size query took the second slot, so hops come from the catalog (approx).
  const hops = seen >= o.sampleAbove || partial ? catalogHops(cat, at.label) : await exactHops(engine, cat, p, base, params, ids);

  let samples: Menu['samples'] = [];
  if (o.samples > 0) {
    // Degrees over a smaller slice once the sample is full: only the top few are shown.
    const cut = seen >= o.sampleAbove ? Math.min(o.sampleAbove, DEGREE_SAMPLE) : o.sampleAbove;
    const slice = ids ? byIds : `${base}\nWITH ${distinct}${at.v} AS n LIMIT ${cut}`;
    const q3 = await engine.query(
      `${slice}\nWITH n, ${degreeExpr(cat, 'n')} AS d, ` +
        `size([t IN $gterms WHERE toUpper(toString(coalesce(n.name, n.address, ''))) CONTAINS t]) AS m\n` +
        `RETURN n.node_id AS id, coalesce(n.name, n.address) AS name, d, m\n` +
        `ORDER BY m DESC, d DESC, id ASC\nLIMIT ${o.samples}`,
      { ...params, gterms: o.goalTerms.map((t) => t.toUpperCase()), ...(ids ? { ids: ids.slice(0, cut) } : {}) },
    );
    samples = q3.rows.map(sampleRow);
  }
  const menu: Menu = { at: { v: at.v, label: at.label, size }, hops, props, samples, cypher };
  if (capped) menu.at.sizeCapped = true;
  if (sampled) menu.sampled = { of: size, used: seen };
  if (absent.length) menu[sampled ? 'notInSample' : 'absent'] = absent;
  return { menu: fitMenu(menu, o.maxChars), hops, size, ...(staged ? { staged: true as const } : {}) };
}

/** Type x direction x target label with frontier-node and edge counts, plus enum rel facets. Small frontiers only. */
async function exactHops(
  engine: Engine,
  cat: Catalog,
  p: Pattern,
  base: string,
  params: Record<string, unknown>,
  ids?: number[],
): Promise<HopOption[]> {
  const alt = relAlt(cat);
  if (!alt) return [];
  const at = lastVar(p);
  const rkeys: Record<string, string[]> = {};
  for (const t of new Set(cat.relTypes.map((x) => x.type))) {
    const ks = relFacetKeys(cat, t).map((k) => k.key);
    if (ks.length) rkeys[t] = ks;
  }
  // One MATCH never reuses a relationship, so the edge a node was reached by cannot be its next hop
  // unless another row reached it by a different edge. Excluding it per node (not per row) stays
  // linear on hub nodes.
  const lastHop = p.hops.at(-1);
  // Without hops the frontier is exactly the anchor nodes: seek them by node_id when the ids are known.
  const expand = lastHop
    ? `${base}\nWITH ${at.v} AS n, ${lastHop.r} AS came\nWITH n, collect(DISTINCT came) AS via\n` +
      `MATCH (n)-[r${alt}]-(t)\nWHERE NOT (size(via) = 1 AND r = via[0])\n`
    : ids
      ? `UNWIND $ids AS id\nMATCH (n:${ident(at.label)}) WHERE n.node_id = id\nMATCH (n)-[r${alt}]-(t)\n`
      : `${base}\nWITH ${at.v} AS n\nMATCH (n)-[r${alt}]-(t)\n`;
  const q2 = await engine.query(
    expand +
      `WITH n, r, type(r) AS ty, startNode(r) = n AS o, labels(t)[0] AS tl\n` +
      `UNWIND [''] + coalesce($rkeys[ty], []) AS k\n` +
      `WITH n, r, ty, o, tl, k, CASE WHEN k = '' THEN '' ELSE r[k] END AS v\nWHERE v IS NOT NULL\n` +
      `RETURN ty, o, tl, k, v, count(DISTINCT n) AS nodes, count(r) AS edges`,
    { ...params, rkeys, ...(ids ? { ids } : {}) },
  );
  const byId = new Map<string, HopOption>();
  for (const r of q2.rows) {
    const type = String(r.ty);
    const dir = r.o === true ? 'out' : 'in';
    const label = String(r.tl);
    if (!tripleExists(cat, type, dir, at.label, label)) continue;
    const id = `${type}\u0000${dir}\u0000${label}`;
    let h = byId.get(id);
    if (!h) byId.set(id, (h = { type, dir, label, nodes: 0, edges: 0, relProps: [] }));
    if (r.k === '') {
      h.nodes = num(r.nodes);
      h.edges = num(r.edges);
    } else {
      const key = String(r.k);
      let rp = h.relProps.find((x) => x.key === key);
      if (!rp) h.relProps.push((rp = { key, top: [] }));
      rp.top.push({ value: scalar(r.v), count: num(r.edges) });
    }
  }
  const hops = sortHops([...byId.values()]);
  for (const h of hops) {
    const order = rkeys[h.type] ?? [];
    h.relProps.sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key));
    for (const rp of h.relProps) rp.top = rp.top.sort(byCount).slice(0, MAX_TOP);
  }
  return hops;
}

/**
 * The menu at the walk's frontier. A whole label never scans (catalog samples, or one node_id lookup for goal-ranked
 * ones); a filtered frontier takes three queries, up to five on a multi-hop walk (see filteredMenu).
 */
export function buildMenu(engine: Engine, cat: Catalog, p: Pattern, o: MenuOptions): Promise<BuiltMenu> {
  return isWholeLabel(p) ? wholeLabelMenu(engine, cat, p, o) : filteredMenu(engine, cat, p, o);
}

const clip = (v: Scalar, n: number): Scalar => (typeof v === 'string' && v.length > n ? v.slice(0, n - 1) + '…' : v);

/**
 * Shrinks a menu until its JSON fits `maxChars`. Enum values offered as filter choices are never
 * clipped (they must stay usable verbatim); lists get shorter, examples and sample names get clipped,
 * and only as a last resort are tail hops, props and samples dropped.
 */
export function fitMenu(full: Menu, maxChars: number): Menu {
  return fitMenuStage(full, maxChars).menu;
}

/**
 * After a trim stage: the values it took from keys, put back key by key in rank order (top values cut to `cap`,
 * two examples clipped) while the menu still fits, so the budget a coarse stage freed is not left unused; then
 * relationship values, hop by hop (two keys, three values each).
 */
function refill(m: Menu, full: Menu, fits: () => boolean, cap: number): void {
  const was = new Map(full.props.map((f) => [f.key, f]));
  for (const f of m.props) {
    const w = was.get(f.key);
    if (w?.top?.length && !f.top?.length) {
      f.top = w.top.slice(0, cap);
      if (!fits()) delete f.top;
    }
    if (w?.examples?.length && !f.examples?.length) {
      f.examples = w.examples.slice(0, 2).map((v) => clip(v, 40));
      if (!fits()) delete f.examples;
    }
  }
  full.hops.forEach((h, i) => {
    const g = m.hops[i];
    if (!g || g.type !== h.type || g.dir !== h.dir || g.label !== h.label || g.relProps.length || !h.relProps.length) return;
    g.relProps = h.relProps.slice(0, 2).map((rp) => ({ key: rp.key, top: rp.top.slice(0, 3) }));
    if (!fits()) g.relProps = [];
  });
}

/** fitMenu, and how far it had to go: 0 untouched, 1-8 its trim stages (then refilled), 9 past them (values, hops, samples, cypher). */
export function fitMenuStage(full: Menu, maxChars: number): { menu: Menu; stage: number } {
  const len = (m: Menu) => JSON.stringify(m).length;
  const m = withValuesNote(structuredClone(full));
  if (len(m) <= maxChars) return { menu: m, stage: 0 };
  const stages: ((m: Menu) => void)[] = [
    // Keys ranked beyond MAX_PROPS lose their values first (the values note says how to get them), so the
    // MAX_PROPS best-filled keys keep theirs longest.
    (m) => {
      for (const f of m.props.slice(MAX_PROPS)) delete f.top;
    },
    (m) => {
      for (const h of m.hops) for (const rp of h.relProps) rp.top = rp.top.slice(0, 5);
      for (const f of m.props) {
        if (f.top) f.top = f.top.slice(0, 5);
        if (f.examples) f.examples = f.examples.slice(0, 2);
      }
    },
    (m) => {
      for (const f of m.props) if (f.examples) f.examples = f.examples.map((v) => clip(v, 40));
      for (const s of m.samples) if (s.name) s.name = String(clip(s.name, 40));
    },
    (m) => {
      for (const h of m.hops) h.relProps = h.relProps.slice(0, 2).map((rp) => ({ key: rp.key, top: rp.top.slice(0, 3) }));
      for (const f of m.props) if (f.top) f.top = f.top.slice(0, 3);
      m.samples = m.samples.slice(0, 3);
    },
    (m) => {
      for (const f of m.props.slice(8)) delete f.examples;
      for (const h of m.hops.slice(6)) h.relProps = [];
    },
    (m) => {
      for (const h of m.hops) h.relProps = [];
    },
    (m) => {
      for (const f of m.props) delete f.examples;
    },
    (m) => {
      for (const f of m.props) if (f.top) f.top = f.top.slice(0, 2);
      m.samples = m.samples.slice(0, 1);
    },
  ];
  // Keys and hops are never dropped while values can go: the least-filled key's values go first.
  const fits = () => len(withValuesNote(m)) <= maxChars;
  for (const [i, stage] of stages.entries()) {
    stage(m);
    if (fits()) {
      refill(m, full, fits, i === stages.length - 1 ? 2 : MAX_TOP_LOW);
      return { menu: m, stage: i + 1 };
    }
  }
  for (let i = m.props.length - 1; i >= 0 && !fits(); i--) delete m.props[i]!.top;
  while (!fits() && m.hops.length) m.hops.pop();
  while (!fits() && m.samples.length) m.samples.pop();
  while (!fits() && m.cypher.length) m.cypher = m.cypher.slice(0, Math.max(0, m.cypher.length - 64));
  while (!fits() && m.props.length) m.props.pop();
  return { menu: m, stage: stages.length + 1 };
}
