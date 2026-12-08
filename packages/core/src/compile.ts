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

class Params {
  readonly values: Record<string, unknown> = {};
  add(value: unknown): string {
    const name = `p${Object.keys(this.values).length}`;
    this.values[name] = value;
    return '$' + name;
  }
}

function filterSql(owner: string, f: Filter, params: Params): string {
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
  const base = it.key ? `${it.v}.${ident(it.key)}` : it.v;
  const baseName = it.key ? `${it.v}_${it.key}` : it.v;
  const expr = it.agg ? `${it.agg}(${it.distinct ? 'DISTINCT ' : ''}${base})` : base;
  const name = it.as ?? (it.agg ? `${it.agg}_${baseName}` : baseName);
  return { expr, as: alias(name.replace(/[^A-Za-z0-9_]/g, '_')) };
}

function assemble(match: string, where: string, tail: string[]): string {
  return [match, where, ...tail].filter((l) => l.length > 0).join('\n');
}

export function compile(p: Pattern, a?: AnswerSpec): { cypher: string; params: Record<string, unknown> } {
  const params = new Params();
  const { match, where } = matchWhere(p, params);
  const last = lastVar(p).v;
  const items = a && a.return.length ? a.return : [{ v: last, key: 'node_id' } as ReturnItem];
  const rendered = items.map(itemExpr);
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
  const params = new Params();
  const { match, where } = matchWhere(p, params);
  const last = lastVar(p).v;
  return { cypher: assemble(match, where, [`RETURN count(DISTINCT ${last}) AS frontier`]), params: params.values };
}
