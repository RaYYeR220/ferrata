import type { Engine, Row } from './engine';

export type PropKind = 'enum' | 'text' | 'date-string' | 'number' | 'bool';
export interface PropInfo {
  ownerKind: 'node' | 'rel';
  owner: string;
  key: string;
  type: string;
  fill: number;
  distinct: number;
  kind: PropKind;
  top: { value: string | number | boolean; count: number }[];
}
export interface Catalog {
  builtAt: string;
  labels: { name: string; count: number }[];
  relTypes: { type: string; from: string; to: string; count: number }[];
  props: PropInfo[];
  /** Per label, the top nodes by data-edge degree, so an unfiltered menu needs no query. Absent in older catalogs. */
  samples?: Record<string, CatalogSample[]>;
}

export interface CatalogSample {
  nodeId: number;
  name: string | null;
  degree: number;
}

export const CATALOG_SAMPLES = 5;

/** Labels that belong to Ferrata itself (catalog, walk ledger); never part of the catalog. */
export const EXCLUDED_LABELS: ReadonlySet<string> = new Set(['FerrataCatalog', 'FLabel', 'FRelType', 'FProp', 'Walk', 'Step', 'Route']);
const DATE_RE = /^\d{2}-[A-Z]{3}-\d{4}$/;
const SAMPLE = 200;
const EXAMPLES = 5;

/** Identifiers come only from the store's own schema; quote them anyway. */
const q = (id: string) => '`' + id.replace(/`/g, '``') + '`';
const num = (v: unknown): number => (typeof v === 'bigint' ? Number(v) : (v as number));
const scalar = (v: unknown): string | number | boolean => (typeof v === 'bigint' ? Number(v) : (v as string | number | boolean));

function baseType(types: unknown): string {
  const first = Array.isArray(types) && types.length > 0 ? String(types[0]) : 'STRING';
  return first.replace(/\s+NOT NULL$/i, '').toUpperCase();
}

const NUMERIC = /^(INTEGER|FLOAT|DOUBLE|INT|NUMBER)/;

function isDateLike(sample: unknown[]): boolean {
  const strings = sample.filter((v): v is string => typeof v === 'string');
  return strings.length > 0 && strings.filter((s) => DATE_RE.test(s)).length / strings.length >= 0.9;
}

async function profileKey(
  engine: Engine,
  match: string,
  v: string,
  total: number,
  type: string,
  enumMax: number,
  topK: number,
): Promise<Pick<PropInfo, 'fill' | 'distinct' | 'kind' | 'top'>> {
  const agg = (await engine.query(`${match} RETURN count(${v}) AS filled, count(DISTINCT ${v}) AS d`)).rows[0] ?? {};
  const filled = num(agg.filled ?? 0);
  const distinct = num(agg.d ?? 0);
  const examples = (vals: unknown[]) => vals.slice(0, EXAMPLES).map((value) => ({ value: scalar(value), count: 1 }));
  let kind: PropKind;
  let top: PropInfo['top'];
  if (distinct > 0 && distinct <= enumMax) {
    const rows = (await engine.query(
      `${match} WHERE ${v} IS NOT NULL RETURN ${v} AS v, count(*) AS c ORDER BY c DESC, v ASC LIMIT ${topK}`,
    )).rows;
    const grouped = rows.map((r) => ({ value: scalar(r.v), count: num(r.c) }));
    // Dates and numbers win over enum: a low-cardinality date column is still not a menu of values.
    if (type.startsWith('BOOL')) [kind, top] = ['bool', grouped];
    else if (isDateLike(grouped.map((g) => g.value))) [kind, top] = ['date-string', examples(grouped.map((g) => g.value))];
    else if (NUMERIC.test(type)) [kind, top] = ['number', examples(grouped.map((g) => g.value))];
    else [kind, top] = ['enum', grouped];
  } else {
    const sample = (await engine.query(`${match} WHERE ${v} IS NOT NULL RETURN ${v} AS v LIMIT ${SAMPLE}`)).rows.map((r: Row) => r.v);
    top = examples(sample);
    kind = type.startsWith('BOOL') ? 'bool' : isDateLike(sample) ? 'date-string' : NUMERIC.test(type) ? 'number' : 'text';
  }
  return { fill: total > 0 ? filled / total : 0, distinct, kind, top };
}

export async function buildCatalog(
  engine: Engine,
  opts: { enumMaxDistinct?: number; topK?: number } = {},
): Promise<Catalog> {
  const enumMax = opts.enumMaxDistinct ?? 300;
  const topK = opts.topK ?? 25;

  const labelNames = (await engine.query('CALL db.labels() YIELD label RETURN label')).rows
    .map((r) => String(r.label))
    .filter((l) => !EXCLUDED_LABELS.has(l))
    .sort();
  const labels: Catalog['labels'] = [];
  for (const name of labelNames) {
    const r = await engine.query(`MATCH (n:${q(name)}) RETURN count(n) AS c`);
    const count = num(r.rows[0]?.c ?? 0);
    if (count > 0) labels.push({ name, count });
  }
  const live = new Set(labels.map((l) => l.name));

  const triples = (await engine.query(
    'MATCH (a)-[r]->(b) RETURN type(r) AS t, labels(a)[0] AS f, labels(b)[0] AS o, count(*) AS c',
  )).rows;
  const relTypes: Catalog['relTypes'] = triples
    .filter((r) => live.has(String(r.f)) && live.has(String(r.o)))
    .map((r) => ({ type: String(r.t), from: String(r.f), to: String(r.o), count: num(r.c) }))
    .sort((a, b) => a.type.localeCompare(b.type) || a.from.localeCompare(b.from) || a.to.localeCompare(b.to));

  const props: PropInfo[] = [];

  const nodeProps = (await engine.query(
    'CALL db.schema.nodeTypeProperties() YIELD nodeType, propertyName, propertyTypes RETURN nodeType, propertyName, propertyTypes',
  )).rows;
  const nodeKeys = new Map<string, Map<string, string>>(); // label -> key -> type
  for (const r of nodeProps) {
    if (r.propertyName == null) continue;
    const owners = String(r.nodeType).split(':').map((s) => s.replace(/^`|`$/g, '')).filter(Boolean);
    for (const label of owners) {
      if (!live.has(label)) continue;
      const m = nodeKeys.get(label) ?? new Map<string, string>();
      if (!m.has(String(r.propertyName))) m.set(String(r.propertyName), baseType(r.propertyTypes));
      nodeKeys.set(label, m);
    }
  }
  for (const { name, count } of labels) {
    for (const [key, type] of [...(nodeKeys.get(name) ?? [])].sort(([a], [b]) => a.localeCompare(b))) {
      const info = await profileKey(engine, `MATCH (n:${q(name)})`, `n.${q(key)}`, count, type, enumMax, topK);
      props.push({ ownerKind: 'node', owner: name, key, type, ...info });
    }
  }

  const relProps = (await engine.query(
    'CALL db.schema.relTypeProperties() YIELD relType, propertyName, propertyTypes RETURN relType, propertyName, propertyTypes',
  )).rows;
  const relKeys = new Map<string, Map<string, string>>();
  const relTotals = new Map<string, number>();
  for (const t of relTypes) relTotals.set(t.type, (relTotals.get(t.type) ?? 0) + t.count);
  for (const r of relProps) {
    if (r.propertyName == null) continue;
    const t = String(r.relType).replace(/^\[:?|\]$/g, '').replace(/^`|`$/g, '');
    if (!relTotals.has(t)) continue;
    const m = relKeys.get(t) ?? new Map<string, string>();
    if (!m.has(String(r.propertyName))) m.set(String(r.propertyName), baseType(r.propertyTypes));
    relKeys.set(t, m);
  }
  for (const t of [...relKeys.keys()].sort()) {
    for (const [key, type] of [...relKeys.get(t)!].sort(([a], [b]) => a.localeCompare(b))) {
      const info = await profileKey(engine, `MATCH ()-[r:${q(t)}]->()`, `r.${q(key)}`, relTotals.get(t)!, type, enumMax, topK);
      props.push({ ownerKind: 'rel', owner: t, key, type, ...info });
    }
  }

  // Top nodes by degree per label, over the catalog's own relationship types (never ledger edges).
  const types = [...new Set(relTypes.map((t) => t.type))].sort();
  const degree = types.length ? `COUNT { (n)-[:${types.map(q).join('|')}]-() }` : '0';
  const samples: Record<string, CatalogSample[]> = {};
  for (const { name } of labels) {
    const r = await engine.query(
      `MATCH (n:${q(name)}) WITH n, ${degree} AS d ORDER BY d DESC, n.node_id ASC LIMIT ${CATALOG_SAMPLES}\n` +
        'RETURN n.node_id AS id, coalesce(n.name, n.address) AS name, d',
    );
    samples[name] = r.rows.map((x) => ({ nodeId: num(x.id), name: x.name == null ? null : String(x.name), degree: num(x.d) }));
  }

  return { builtAt: new Date().toISOString(), labels, relTypes, props, samples };
}

export async function writeCatalog(engine: Engine, cat: Catalog): Promise<void> {
  await engine.query('MATCH (c:FerrataCatalog) OPTIONAL MATCH (c)-[:HAS]->(x) DETACH DELETE x, c');
  await engine.query('CREATE (:FerrataCatalog {builtAt: $builtAt, json: $json})', {
    builtAt: cat.builtAt,
    json: JSON.stringify(cat),
  });
  await engine.query(
    'MATCH (c:FerrataCatalog) UNWIND $rows AS row CREATE (c)-[:HAS]->(:FLabel {name: row.name, count: row.count})',
    { rows: cat.labels },
  );
  await engine.query(
    'MATCH (c:FerrataCatalog) UNWIND $rows AS row CREATE (c)-[:HAS]->(:FRelType {type: row.type, from: row.from, to: row.to, count: row.count})',
    { rows: cat.relTypes },
  );
  await engine.query(
    `MATCH (c:FerrataCatalog) UNWIND $rows AS row
     CREATE (c)-[:HAS]->(:FProp {ownerKind: row.ownerKind, owner: row.owner, key: row.key, type: row.type,
       fill: row.fill, distinct: row.distinct, kind: row.kind, top: row.top})`,
    { rows: cat.props.map((p) => ({ ...p, top: JSON.stringify(p.top) })) },
  );
}

export async function loadCatalog(engine: Engine): Promise<Catalog | null> {
  const r = await engine.query('MATCH (c:FerrataCatalog) RETURN c.json AS json LIMIT 1');
  const json = r.rows[0]?.json;
  return typeof json === 'string' ? (JSON.parse(json) as Catalog) : null;
}

export function propOf(cat: Catalog, ownerKind: 'node' | 'rel', owner: string, key: string): PropInfo | undefined {
  return cat.props.find((p) => p.ownerKind === ownerKind && p.owner === owner && p.key === key);
}
