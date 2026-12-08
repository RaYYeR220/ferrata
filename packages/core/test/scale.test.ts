import { beforeAll, describe, expect, it } from 'vitest';
import { buildCatalog, Cursor, type Catalog, type Engine } from '@ferrata/core';
// Test-only: small synthetic stores, through the workspace alias (as fixture/open.ts does).
import { openNative } from '@ferrata/engine-native';
import { openFixture } from './fixture/open';

/** Counts every statement the cursor sends. */
function counting(inner: Engine): Engine & { log: string[] } {
  const log: string[] = [];
  return { ...inner, log, query: (cypher, params) => (log.push(cypher), inner.query(cypher, params)) };
}

let engine: Engine;
let cat: Catalog;

beforeAll(async () => {
  engine = await openFixture({ readOnly: true });
  cat = await buildCatalog(engine);
});

describe('connect returns simple, distinct paths', () => {
  /** The full store's WINTRIS case: an officer with two parallel officer_of edges to the entity. */
  async function parallelStore(): Promise<{ e: Engine; c: Catalog }> {
    const e = openNative(':memory:');
    await e.query("CREATE (:Entity {node_id: 1, name: 'WINTRIS INC.'}), (:Officer {node_id: 2, name: 'ANNA'}), (:Intermediary {node_id: 3, name: 'INTERCONSULT'})");
    await e.query("MATCH (a:Officer {node_id: 2}), (w:Entity {node_id: 1}) CREATE (a)-[:officer_of {link: 'shareholder of'}]->(w), (a)-[:officer_of {link: 'shareholder of'}]->(w)");
    await e.query('MATCH (i:Intermediary {node_id: 3}), (w:Entity {node_id: 1}) CREATE (i)-[:intermediary_of]->(w)');
    return { e, c: await buildCatalog(e) };
  }

  it('drops trails that revisit a node', async () => {
    const { e, c } = await parallelStore();
    // SHORTEST 3 also yields WINTRIS -officer_of- ANNA -officer_of- WINTRIS -intermediary_of- INTERCONSULT.
    const r = await new Cursor(e, c).connect(1, 3);
    if (!r.ok) throw new Error(r.refusal.message);
    expect(r.paths.map((p) => p.nodes.map((n) => n.nodeId))).toEqual([[1, 3]]);
  });

  it('keeps one path per node sequence when parallel edges duplicate it', async () => {
    const { e, c } = await parallelStore();
    const r = await new Cursor(e, c).connect(2, 3);
    if (!r.ok) throw new Error(r.refusal.message);
    expect(r.paths.map((p) => p.nodes.map((n) => n.nodeId))).toEqual([[2, 1, 3]]);
    expect(r.paths[0]!.rels).toEqual(['officer_of', 'intermediary_of']);
  });

  it('still returns up to k distinct simple paths', async () => {
    const r = await new Cursor(engine, cat).connect(2001, 3001);
    if (!r.ok) throw new Error(r.refusal.message);
    expect(r.paths.length).toBe(3);
    const seqs = r.paths.map((p) => p.nodes.map((n) => n.nodeId).join(','));
    expect(new Set(seqs).size).toBe(3);
    for (const p of r.paths) expect(new Set(p.nodes.map((n) => n.nodeId)).size).toBe(p.nodes.length);
  });
});

describe('refusals stay bounded on large frontiers (OOM safety)', () => {
  it('siblings on a frontier above sampleAbove: equality on known spellings only, and a LIMIT', async () => {
    const e = counting(engine);
    const c = new Cursor(e, cat, { sampleAbove: 3 });
    expect((await c.start('Entity')).ok).toBe(true); // 10 entities > 3: large
    e.log.length = 0;
    const r = await c.filter('jurisdiction', '=', 'British Virgin Islands');
    if (r.ok) throw new Error('expected a refusal');
    expect(r.refusal.suggestions).toContainEqual({ key: 'jurisdiction', value: 'BVI', count: 5 });
    const sib = e.log.filter((q) => q.includes('AS hit'));
    expect(sib).toHaveLength(1);
    expect(sib[0]).toMatch(/LIMIT 2000\n/);
    expect(sib[0]).not.toMatch(/toLower/);
    expect(sib[0]).toContain('e0.jurisdiction_description IN $sp');
  });

  it('a filtered large frontier: same bound, counts from a sample marked as such', async () => {
    const e = counting(engine);
    const c = new Cursor(e, cat, { sampleAbove: 3 });
    expect((await c.start('Entity')).ok).toBe(true);
    expect((await c.filter('status', '=', 'Shelf company')).ok).toBe(true); // 5 > 3
    e.log.length = 0;
    const r = await c.filter('jurisdiction', '=', 'Atlantis');
    if (r.ok) throw new Error('expected a refusal');
    expect(r.refusal.code).toBe('unknown_value');
    expect(r.refusal.message).toContain('counts from a sample of the frontier');
    // Every grounding statement reads a bounded number of rows.
    for (const q of e.log.filter((x) => / AS x\b/.test(x))) expect(q).toMatch(/LIMIT \d+/);
  });

  it('a value the label lacks is refused from the catalog, before any frontier scan', async () => {
    const e = counting(engine);
    const c = new Cursor(e, cat);
    expect((await c.start('Entity')).ok).toBe(true);
    expect((await c.filter('status', '=', 'Shelf company')).ok).toBe(true);
    e.log.length = 0;
    const r = await c.filter('jurisdiction', '=', 'Atlantis');
    expect(r.ok).toBe(false);
    expect(e.log.some((q) => q.includes('jurisdiction IN $fvals'))).toBe(false);
  });
});

describe('find never touches the fulltext index', () => {
  it('resolves names from the in-process name index', async () => {
    const bare = counting(await openFixture({ fulltext: false }));
    const bareCat = await buildCatalog(bare);
    const c = new Cursor(bare, bareCat);
    bare.log.length = 0;
    const r = await c.find('MOSSACK FONSECA & CO.');
    if (!r.ok) throw new Error(r.refusal.message);
    expect(r.hits.map((h) => [h.nodeId, h.degree])).toEqual([[3001, 8], [3002, 2]]);
    expect(bare.log.some((q) => /fulltext/i.test(q))).toBe(false);
    // Built once per engine: a second cursor's find reads only node details.
    bare.log.length = 0;
    expect((await new Cursor(bare, bareCat).find("O'BRIEN HOLDINGS")).ok).toBe(true);
    expect(bare.log.every((q) => q.startsWith('UNWIND $ids AS id'))).toBe(true);
  });
});

describe('menus pick an index-friendly plan', () => {
  it('scans the anchor only when no node of the walk is selective', async () => {
    const e = counting(engine);
    const c = new Cursor(e, cat, { sampleAbove: 3 });
    expect((await c.start('Entity')).ok).toBe(true);
    e.log.length = 0;
    expect((await c.filter('status', '=', 'Shelf company')).ok).toBe(true); // ~5 of 10: unselective at 3
    expect(e.log.filter((q) => q.includes('USING SCAN e0:Entity')).length).toBeGreaterThan(0);
    const d = counting(engine);
    const f = new Cursor(d, cat, { sampleAbove: 3 });
    expect((await f.start('Entity')).ok).toBe(true);
    d.log.length = 0;
    expect((await f.filter('name', '=', 'GOLDEN HARBOUR LTD.')).ok).toBe(true); // one node: selective
    expect(d.log.some((q) => q.includes('USING SCAN'))).toBe(false);
  });
});
