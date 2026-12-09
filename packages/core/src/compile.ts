import { lastVar, type AnswerSpec, type Filter, type Hop, type NodeVar, type Pattern, type ReturnItem } from './pattern';

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Labels, types and keys come from the store catalog; quote anything that is not a plain identifier. */
function ident(name: string): string {
  return IDENT.test(name) ? name : '`' + name.replace(/`/g, '``') + '`';
}

function alias(name: string): string {
  if (!IDENT.test(name)) throw new Error(`invalid alias: ${name}`);
  return name;
}

function varName(name: string, what: string): string {
  if (typeof name !== 'string' || !IDENT.test(name)) throw new Error(`invalid ${what}: ${String(name)}`);
  return name;
}

const OPS: ReadonlySet<string> = new Set(['=', '<>', 'IN', 'CONTAINS', 'STARTS WITH', '>', '>=', '<', '<=', 'IS NULL', 'IS NOT NULL']);
const AGGS: ReadonlySet<string> = new Set(['count', 'collect', 'min', 'max', 'sum', 'avg']);

function checkPattern(p: Pattern): void {
  varName(p.anchor.v, 'variable');
  const seen = new Set([p.anchor.v]);
  for (const h of p.hops) {
    if (h.dir !== 'out' && h.dir !== 'in') throw new Error(`invalid direction: ${String(h.dir)}`);
    for (const name of [varName(h.r, 'relationship variable'), varName(h.target.v, 'variable')]) {
      if (seen.has(name)) throw new Error(`duplicate variable: ${name}`);
      seen.add(name);
    }
  }
}

class Params {
  readonly values: Record<string, unknown> = {};
  add(value: unknown): string {
    const name = `p${Object.keys(this.values).length}`;
    this.values[name] = value;
    return '$' + name;
  }
}

function filterSql(owner: string, f: Filter, params: Params): string {
  if (!OPS.has(f.op)) throw new Error(`invalid operator: ${String(f.op)}`);
  const lhs = `${owner}.${ident(f.key)}`;
  if (f.op === 'IS NULL' || f.op === 'IS NOT NULL') return `${lhs} ${f.op}`;
  if (f.op === 'IN' && !Array.isArray(f.value)) throw new Error('IN needs an array value');
  if (f.value === undefined) throw new Error(`${f.op} needs a value`);
  return `${lhs} ${f.op} ${params.add(f.value)}`;
}

function nodeConds(n: NodeVar, params: Params): string[] {
  const out: string[] = [];
  if (n.nodeId !== undefined) out.push(`${n.v}.node_id = ${params.add(n.nodeId)}`);
  for (const f of n.filters) out.push(filterSql(n.v, f, params));
  return out;
}

function matchWhere(p: Pattern, params: Params): { match: string; where: string } {
  let match = `MATCH (${p.anchor.v}:${ident(p.anchor.label)})`;
  const conds = nodeConds(p.anchor, params);
  for (const h of p.hops) {
    const rel = `[${h.r}:${ident(h.type)}]`;
    const t = `(${h.target.v}:${ident(h.target.label)})`;
    match += h.dir === 'out' ? `-${rel}->${t}` : `<-${rel}-${t}`;
    for (const f of h.relFilters) conds.push(filterSql(h.r, f, params));
    conds.push(...nodeConds(h.target, params));
  }
  return { match, where: conds.length ? `WHERE ${conds.join(' AND ')}` : '' };
}

function itemExpr(it: ReturnItem): { expr: string; as: string } {
  varName(it.v, 'return variable');
  if (it.agg !== undefined && !AGGS.has(it.agg)) throw new Error(`invalid aggregate: ${String(it.agg)}`);
  const base = it.key ? `${it.v}.${ident(it.key)}` : it.v;
  const baseName = it.key ? `${it.v}_${it.key}` : it.v;
  const expr = it.agg ? `${it.agg}(${it.distinct ? 'DISTINCT ' : ''}${base})` : base;
  if (it.as !== undefined) return { expr, as: alias(it.as) };
  return { expr, as: alias((it.agg ? `${it.agg}_${baseName}` : baseName).replace(/[^A-Za-z0-9_]/g, '_')) };
}

/**
 * How an answer is compiled. `staged`: the walk's MATCH is deduplicated hop by hop (`stagedMatch`); only for
 * answers whose rows depend on the set of last nodes, never on how many paths reach them. `keyset`: one page of
 * an answer of one whole node per row, in node id order: `... AND id(x) > $__after WITH x ORDER BY id(x)
 * LIMIT $__limit RETURN x AS <alias>` (the answer's own limit is the caller's bound).
 */
export interface CompileOptions {
  staged?: boolean;
  keyset?: boolean;
}

/** Without an AnswerSpec the query ends `RETURN <last>.node_id AS <last>_node_id`. */
export function compile(p: Pattern, a?: AnswerSpec, opts: CompileOptions = {}): { cypher: string; params: Record<string, unknown> } {
  checkPattern(p);
  if (a && a.return.length === 0) throw new Error('answer needs at least one return item');
  const params = new Params();
  const head = opts.staged && p.hops.length >= 2 && stagedExact(p) ? stagedMatch(p, params) : assembleHead(p, params);
  const last = lastVar(p).v;
  const items = a ? a.return : [{ v: last, key: 'node_id' } as ReturnItem];
  const rendered = items.map(itemExpr);
  const aliases = new Set<string>();
  for (const r of rendered) {
    if (aliases.has(r.as)) throw new Error(`duplicate return alias: ${r.as}`);
    aliases.add(r.as);
  }
  if (opts.keyset) {
    const it = items[0]!;
    if (items.length !== 1 || it.key !== undefined || it.agg !== undefined || a?.orderBy?.length) throw new Error('keyset pages need one whole node per row');
    // id(), deprecated in Cypher 5 and still supported by Relate 1.5, is kept: integer ids order the keyset pages,
    // and the eval's runs used this compiled form.
    const cond = `id(${it.v}) > $__after`;
    const at = head.length - 1;
    if (head[at]!.startsWith('WHERE ')) head[at] += ` AND ${cond}`;
    else head.push(`WHERE ${cond}`);
    const tail = [`WITH ${a?.distinct ? 'DISTINCT ' : ''}${it.v}`, `ORDER BY id(${it.v})`, 'LIMIT $__limit', `RETURN ${it.v} AS ${rendered[0]!.as}`];
    return { cypher: [...head, ...tail].join('\n'), params: params.values };
  }
  const tail = [`RETURN ${a?.distinct ? 'DISTINCT ' : ''}${rendered.map((r) => `${r.expr} AS ${r.as}`).join(', ')}`];
  if (a?.orderBy?.length) {
    const parts = a.orderBy.map((o) => {
      const r = rendered[o.item];
      if (!r) throw new Error(`orderBy item ${o.item} out of range`);
      return `${r.as}${o.desc ? ' DESC' : ''}`;
    });
    tail.push(`ORDER BY ${parts.join(', ')}`);
  }
  if (a?.limit !== undefined) {
    if (!Number.isInteger(a.limit) || a.limit < 0) throw new Error('limit must be a non-negative integer');
    tail.push(`LIMIT ${a.limit}`);
  }
  return { cypher: [...head, ...tail].join('\n'), params: params.values };
}

/** The single MATCH and its WHERE (if any), as lines. */
function assembleHead(p: Pattern, params: Params): string[] {
  const { match, where } = matchWhere(p, params);
  return [match, where].filter((l) => l.length > 0);
}

export function frontierCypher(p: Pattern): { cypher: string; params: Record<string, unknown> } {
  checkPattern(p);
  const params = new Params();
  const last = lastVar(p).v;
  return { cypher: [...assembleHead(p, params), `RETURN count(DISTINCT ${last}) AS frontier`].join('\n'), params: params.values };
}

/** The (start label, end label) an edge of hop `i` must have. */
function edgeEnds(p: Pattern, i: number): [string, string] {
  const h = p.hops[i]!;
  const from = i === 0 ? p.anchor.label : p.hops[i - 1]!.target.label;
  return h.dir === 'out' ? [from, h.target.label] : [h.target.label, from];
}

/**
 * No two hops at least two apart can be the same edge (same type, same end labels). One MATCH never uses an
 * edge twice; the hop-by-hop form enforces that only between neighbouring hops, so it is the same frontier
 * exactly when this holds. That assumes one label per node: on a store with multi-label nodes (ICIJ has
 * Intermediary:Officer ones) two hops with different end labels can still share an edge.
 */
export function stagedExact(p: Pattern): boolean {
  for (let i = 0; i < p.hops.length; i++) {
    for (let j = i + 2; j < p.hops.length; j++) {
      if (p.hops[i]!.type !== p.hops[j]!.type) continue;
      const [a, b] = edgeEnds(p, i);
      const [c, d] = edgeEnds(p, j);
      if (a === c && b === d) return false;
    }
  }
  return true;
}

/**
 * The walk's MATCH deduplicated hop by hop: each MATCH after the first starts from the DISTINCT nodes the
 * previous hop reached, so the work grows with the edges walked, not with the paths (e0 <- i1 -> e2 through a
 * hub intermediary has |e0| x |e2| paths but |e0| + |e2| edges; the single MATCH with DISTINCT timed out or hit
 * Relate's 256 MB value limit on those). Rows are (previous node, last edge, last node), each edge once.
 *
 * The same last nodes as the single MATCH when `stagedExact` (and its one-label-per-node assumption) holds:
 * one MATCH never uses an edge twice, and two neighbouring hops of one type could (there and straight back), so
 * the previous hop's edges are carried as min/max id and a next edge is excluded only when it is the one and only
 * edge that reached its node (id() is kept for that equality, as the eval's runs compiled it). The last MATCH
 * always has a WHERE line, so callers can AND to it.
 */
function stagedMatch(p: Pattern, params: Params): string[] {
  const rel = (h: Hop) => `[${h.r}:${ident(h.type)}]`;
  const step = (h: Hop, from: string) => `(${from})${h.dir === 'out' ? `-${rel(h)}->` : `<-${rel(h)}-`}(${h.target.v}:${ident(h.target.label)})`;
  const first = p.hops[0]!;
  const lines = [`MATCH ${step(first, `${p.anchor.v}:${ident(p.anchor.label)}`)}`];
  let conds = [...nodeConds(p.anchor, params), ...first.relFilters.map((f) => filterSql(first.r, f, params)), ...nodeConds(first.target, params)];
  for (let i = 1; i < p.hops.length; i++) {
    const prev = p.hops[i - 1]!;
    const h = p.hops[i]!;
    if (conds.length) lines.push(`WHERE ${conds.join(' AND ')}`);
    const n = prev.target.v;
    const back = prev.type === h.type;
    lines.push(back ? `WITH ${n}, min(id(${prev.r})) AS lo_${prev.r}, max(id(${prev.r})) AS hi_${prev.r}` : `WITH DISTINCT ${n}`);
    lines.push(`MATCH ${step(h, n)}`);
    conds = [...h.relFilters.map((f) => filterSql(h.r, f, params)), ...nodeConds(h.target, params)];
    if (back) conds.push(`NOT (lo_${prev.r} = hi_${prev.r} AND id(${h.r}) = lo_${prev.r})`);
  }
  lines.push(`WHERE ${conds.length ? conds.join(' AND ') : 'true'}`);
  return lines;
}

/** The frontier of `frontierCypher`, deduplicated hop by hop (see `stagedMatch`); the single MATCH when not `stagedExact`. */
export function stagedFrontierCypher(p: Pattern): { cypher: string; params: Record<string, unknown> } {
  if (p.hops.length < 2 || !stagedExact(p)) return frontierCypher(p);
  checkPattern(p);
  const params = new Params();
  return { cypher: [...stagedMatch(p, params), `RETURN count(DISTINCT ${lastVar(p).v}) AS frontier`].join('\n'), params: params.values };
}
