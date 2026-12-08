import { lastVar, type AnswerSpec, type Filter, type NodeVar, type Pattern, type ReturnItem } from './pattern';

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

function assemble(match: string, where: string, tail: string[]): string {
  return [match, where, ...tail].filter((l) => l.length > 0).join('\n');
}

/** Without an AnswerSpec the query ends `RETURN <last>.node_id AS <last>_node_id`. */
export function compile(p: Pattern, a?: AnswerSpec): { cypher: string; params: Record<string, unknown> } {
  checkPattern(p);
  if (a && a.return.length === 0) throw new Error('answer needs at least one return item');
  const params = new Params();
  const { match, where } = matchWhere(p, params);
  const last = lastVar(p).v;
  const items = a ? a.return : [{ v: last, key: 'node_id' } as ReturnItem];
  const rendered = items.map(itemExpr);
  const aliases = new Set<string>();
  for (const r of rendered) {
    if (aliases.has(r.as)) throw new Error(`duplicate return alias: ${r.as}`);
    aliases.add(r.as);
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
  return { cypher: assemble(match, where, tail), params: params.values };
}

export function frontierCypher(p: Pattern): { cypher: string; params: Record<string, unknown> } {
  checkPattern(p);
  const params = new Params();
  const { match, where } = matchWhere(p, params);
  const last = lastVar(p).v;
  return { cypher: assemble(match, where, [`RETURN count(DISTINCT ${last}) AS frontier`]), params: params.values };
}
