import { beforeAll, describe, expect, it } from 'vitest';
import { buildStore, Cursor, loadCatalog, type Catalog, type Engine } from '@ferrata/core';
import { openFixture } from './fixture/open';

let engine: Engine;
let catalog: Catalog;

const indexes = async () =>
  (await engine.query('SHOW INDEXES YIELD name, type, labelsOrTypes, properties RETURN name, type, labelsOrTypes, properties')).rows as {
    name: string;
    type: string;
    labelsOrTypes: string[] | null;
    properties: string[] | null;
  }[];

const rangeOn = (rows: Awaited<ReturnType<typeof indexes>>, label: string, key: string) =>
  rows.filter((r) => r.type === 'RANGE' && r.labelsOrTypes?.length === 1 && r.labelsOrTypes[0] === label && r.properties?.join() === key);

beforeAll(async () => {
  // As pulled: no fulltext index, no node_id indexes; one name index under a foreign name, as Neo4j's schema had.
  engine = await openFixture({ fulltext: false });
  await engine.query('CREATE RANGE INDEX `index_625ada71` FOR (n:`Entity`) ON (n.`name`)');
  ({ catalog } = await buildStore(engine));
}, 60000);

describe('buildStore', () => {
  it('makes find work through the fulltext index', async () => {
    const r = await new Cursor(engine, catalog).find('MOSSACK');
    if (!r.ok) throw new Error(r.refusal.message);
    expect(r.hits.map((h) => h.nodeId)).toEqual(expect.arrayContaining([3001, 3002]));
  });

  it('writes a catalog the store can load', async () => {
    const loaded = await loadCatalog(engine);
    expect(loaded).not.toBeNull();
    expect(loaded?.labels.map((l) => l.name)).toEqual(['Address', 'Entity', 'Intermediary', 'Officer', 'Other']);
    expect(loaded).toEqual(catalog);
  });

  it('keeps the fulltext index definition', async () => {
    const ft = (await indexes()).find((r) => r.name === 'ferrata_names');
    expect(ft?.type).toBe('FULLTEXT');
    expect(ft?.labelsOrTypes).toEqual(['Entity', 'Officer', 'Intermediary', 'Other', 'Address']);
    expect(ft?.properties).toEqual(['name', 'address']);
  });

  it('indexes node_id on every data label, and name where it was missing, never twice', async () => {
    const rows = await indexes();
    for (const l of ['Address', 'Entity', 'Intermediary', 'Officer', 'Other']) expect(rangeOn(rows, l, 'node_id')).toHaveLength(1);
    for (const l of ['Entity', 'Intermediary', 'Officer', 'Other']) expect(rangeOn(rows, l, 'name')).toHaveLength(1);
    expect(rangeOn(rows, 'Entity', 'name')[0]?.name).toBe('index_625ada71');
    // The fixture's Address nodes carry `address`, not `name`.
    expect(rangeOn(rows, 'Address', 'name')).toHaveLength(0);
    for (const l of ['FerrataCatalog', 'FLabel', 'FRelType', 'FProp', 'Walk', 'Step', 'Route']) {
      expect(rows.some((r) => r.type === 'RANGE' && r.labelsOrTypes?.[0] === l && r.properties?.join() === 'node_id')).toBe(false);
    }
  });

  it('creates the ledger schema', async () => {
    const rows = await indexes();
    expect(rows.some((r) => r.name === 'route_goal')).toBe(true);
  });

  it('is idempotent', async () => {
    const before = (await indexes()).length;
    const again = await buildStore(engine);
    expect((await indexes()).length).toBe(before);
    expect(again.catalog.labels).toEqual(catalog.labels);
    const n = await engine.query('MATCH (c:FerrataCatalog) RETURN count(c) AS n');
    expect(n.rows[0]?.n).toBe(1);
  }, 60000);

  it('refuses a read-only engine before touching the store', async () => {
    const log: string[] = [];
    const ro: Engine = { ...engine, readOnly: true, query: (c, p) => (log.push(c), engine.query(c, p)) };
    await expect(buildStore(ro)).rejects.toThrow(/read-only/);
    expect(log).toEqual([]);
  });
});
