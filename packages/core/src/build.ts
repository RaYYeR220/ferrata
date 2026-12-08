import { buildCatalog, EXCLUDED_LABELS, writeCatalog, type Catalog } from './catalog';
import type { Engine } from './engine';
import { ensureLedgerSchema } from './ledger';

/**
 * Kept in the store for Cypher users; the cursor no longer queries it (Relate 1.5.0 answers each fulltext
 * query by a full scan, 17-28 s on the full store), find() uses the in-process NameIndex instead.
 */
export const FULLTEXT_DDL =
  'CREATE FULLTEXT INDEX ferrata_names IF NOT EXISTS FOR (n:Entity|Officer|Intermediary|Other|Address) ON EACH [n.name, n.address]';

/** Labels come only from the store's own schema; quote them anyway. */
const q = (id: string) => '`' + id.replace(/`/g, '``') + '`';
const indexName = (label: string, key: string) => q(`ferrata_${label.toLowerCase()}_${key}`);

/**
 * Range indexes for lookups by node_id (focus, connect, ledger SAW) on every data label, and by name where
 * the label has names. IF NOT EXISTS also skips a key that already has an equivalent index under another
 * name, as a pulled store has for some labels.
 */
async function rangeIndexes(engine: Engine): Promise<string[]> {
  const labels = (await engine.query('CALL db.labels() YIELD label RETURN label')).rows
    .map((r) => String(r.label))
    .filter((l) => !EXCLUDED_LABELS.has(l))
    .sort();
  const named = new Set<string>();
  const props = await engine.query(
    'CALL db.schema.nodeTypeProperties() YIELD nodeType, propertyName RETURN nodeType, propertyName',
  );
  for (const r of props.rows) {
    if (r.propertyName !== 'name') continue;
    for (const l of String(r.nodeType).split(':')) named.add(l.replace(/^`|`$/g, ''));
  }
  const ddl: string[] = [];
  for (const l of labels) {
    ddl.push(`CREATE RANGE INDEX ${indexName(l, 'node_id')} IF NOT EXISTS FOR (n:${q(l)}) ON (n.node_id)`);
    if (named.has(l)) ddl.push(`CREATE RANGE INDEX ${indexName(l, 'name')} IF NOT EXISTS FOR (n:${q(l)}) ON (n.name)`);
  }
  for (const stmt of ddl) await engine.query(stmt);
  return ddl;
}

/**
 * Prepares a pulled store for Ferrata: the fulltext index (off the cursor's path), node_id/name range indexes, the
 * catalog (built and written into the store) and the walk-ledger schema. Idempotent. Needs a writable engine.
 */
export async function buildStore(engine: Engine): Promise<{ catalog: Catalog; ddl: string[] }> {
  if (engine.readOnly) throw new Error('buildStore needs a writable engine; this one is read-only');
  await engine.query(FULLTEXT_DDL);
  const ddl = [FULLTEXT_DDL, ...(await rangeIndexes(engine))];
  const catalog = await buildCatalog(engine);
  await writeCatalog(engine, catalog);
  await ensureLedgerSchema(engine);
  return { catalog, ddl };
}
