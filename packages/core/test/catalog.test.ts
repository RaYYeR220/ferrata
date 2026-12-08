import { beforeAll, describe, expect, it } from 'vitest';
import { buildCatalog, loadCatalog, propOf, writeCatalog, type Catalog } from '@ferrata/core';
import type { Engine } from '@ferrata/core';
import { openFixture } from './fixture/open';

let engine: Engine;
let cat: Catalog;

beforeAll(async () => {
  engine = await openFixture();
  cat = await buildCatalog(engine);
});

describe('catalog', () => {
  it('labels and counts', () => {
    expect(cat.labels.find((l) => l.name === 'Intermediary')?.count).toBe(3);
    expect(cat.labels.find((l) => l.name === 'Entity')?.count).toBe(10);
    expect(cat.labels.some((l) => l.name === 'FLabel')).toBe(false);
  });

  it('rel triples carry direction', () => {
    expect(cat.relTypes).toContainEqual(expect.objectContaining({ type: 'intermediary_of', from: 'Intermediary', to: 'Entity', count: 10 }));
    expect(cat.relTypes.some((r) => r.from === 'Entity' && r.type === 'intermediary_of')).toBe(false);
  });

  it('enum props get top values', () => {
    const p = propOf(cat, 'node', 'Entity', 'jurisdiction');
    expect(p?.kind).toBe('enum');
    expect(p?.top).toContainEqual({ value: 'BVI', count: 5 });
    expect(p?.fill).toBe(1);
    expect(p?.distinct).toBe(3);
  });

  it('date strings detected', () => {
    expect(propOf(cat, 'node', 'Entity', 'incorporation_date')?.kind).toBe('date-string');
  });

  it('number props', () => {
    expect(propOf(cat, 'node', 'Entity', 'node_id')?.kind).toBe('number');
  });

  it('rel props', () => {
    const p = propOf(cat, 'rel', 'officer_of', 'link');
    expect(p?.top.map((t) => t.value)).toContain('shareholder of');
  });

  it('keeps the top nodes by degree per label, for unfiltered menus', () => {
    expect(cat.samples?.Intermediary).toEqual([
      { nodeId: 3001, name: 'MOSSACK FONSECA & CO.', degree: 8 },
      { nodeId: 3003, name: 'ALPHA TRUST SERVICES', degree: 4 },
      { nodeId: 3002, name: 'MOSSACK FONSECA & CO.', degree: 2 },
    ]);
    expect(Object.keys(cat.samples ?? {}).sort()).toEqual(cat.labels.map((l) => l.name).sort());
    for (const s of Object.values(cat.samples ?? {})) {
      expect(s.length).toBeLessThanOrEqual(5);
      expect(s.map((x) => x.degree)).toEqual([...s.map((x) => x.degree)].sort((a, b) => b - a));
    }
    expect(cat.samples?.Address?.slice(0, 3).map((x) => [x.nodeId, x.degree])).toEqual([[4001, 3], [4002, 3], [4003, 3]]);
  });

  it('respects enumMaxDistinct', async () => {
    const small = await buildCatalog(engine, { enumMaxDistinct: 2 });
    expect(propOf(small, 'node', 'Entity', 'jurisdiction')?.kind).toBe('text');
    expect(propOf(small, 'node', 'Entity', 'jurisdiction')?.top).toHaveLength(5);
  });

  it('round-trips through the store, replacing prior catalog, and stays out of itself', async () => {
    await writeCatalog(engine, cat);
    await writeCatalog(engine, cat);
    const loaded = await loadCatalog(engine);
    expect(loaded).toEqual(cat);
    const n = await engine.query('MATCH (c:FerrataCatalog) RETURN count(c) AS n');
    expect(n.rows[0]!.n).toBe(1);
    const again = await buildCatalog(engine);
    expect(again.labels.map((l) => l.name)).toEqual(cat.labels.map((l) => l.name));
    expect(again.relTypes.some((r) => r.type === 'HAS')).toBe(false);
  });

  it('loadCatalog returns null when absent', async () => {
    const fresh = await openFixture();
    expect(await loadCatalog(fresh)).toBeNull();
    await fresh.close();
  });
});
