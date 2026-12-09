import { beforeAll, describe, expect, it } from 'vitest';
import { buildCatalog, Cursor, ensureLedgerSchema, recordWalk, type Catalog, type Engine } from '@ferrata/core';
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
    expect(r.refusal.message).toContain('(counts from the first 3 frontier nodes)');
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

describe('bounded scans, namesakes, trails and refusals at scale', () => {
  it('a bounded type check that misses a value does not refuse it when the frontier has it', async () => {
    // link as a text key (as on the full store): no catalog shortcut, so the bounded edge scan runs.
    const textCat = await buildCatalog(engine, { enumMaxDistinct: 2 });
    const c = new Cursor(engine, textCat, { typeScan: 2 });
    expect((await c.start('Entity')).ok).toBe(true);
    expect((await c.hop('officer_of', 'in')).ok).toBe(true);
    // 'secretary of' is the 21st officer_of edge: past the 2-edge bound, but in the frontier.
    const inList = await c.filterRel('link', 'IN', ['secretary of']);
    if (!inList.ok) throw new Error(inList.refusal.message);
    expect(inList.menu.at.size).toBe(1);
    expect((await c.back()).ok).toBe(true);
    expect((await c.filterRel('link', '<>', 'secretary of')).ok).toBe(true);
    expect((await c.back()).ok).toBe(true);
    const none = await c.filterRel('link', 'IN', ['vice president of']);
    if (none.ok) throw new Error('expected a refusal');
    expect(none.refusal.code).toBe('unknown_value');
    expect(none.refusal.message).toContain('not among the first 2 officer_of edges');
    expect(none.refusal.message).not.toContain('relationship has no link');
  });

  it('text near-match counts from a bounded scan say so', async () => {
    const textCat = await buildCatalog(engine, { enumMaxDistinct: 4 });
    // sampleAbove 1: the 5-entity BVI frontier is large, and its text scan reads 4 x 1 = 4 rows.
    const c = new Cursor(engine, textCat, { sampleAbove: 1 });
    expect((await c.start('Entity')).ok).toBe(true);
    expect((await c.filter('jurisdiction', '=', 'BVI')).ok).toBe(true);
    const r = await c.filter('name', '=', 'harbour');
    if (r.ok) throw new Error('expected a refusal');
    expect(r.refusal.suggestions).toContainEqual({ key: 'name', value: 'GOLDEN HARBOUR LTD.', count: 1 });
    expect(r.refusal.message).toContain('(counts from the first 4 frontier nodes)');
    // Read in full (frontier smaller than the bound): the counts are real, no note.
    const d = new Cursor(engine, textCat, { sampleAbove: 3 });
    expect((await d.start('Entity')).ok).toBe(true);
    expect((await d.filter('jurisdiction', '=', 'BVI')).ok).toBe(true);
    const full = await d.filter('name', '=', 'harbour');
    if (full.ok) throw new Error('expected a refusal');
    expect(full.refusal.message).not.toContain('counts from');
  });

  it('a whole-label text scan groups at most 2,000 matches (index cold)', async () => {
    const e = counting(engine);
    const c = new Cursor(e, cat);
    expect((await c.start('Entity')).ok).toBe(true);
    e.log.length = 0;
    const r = await c.filter('name', 'CONTAINS', 'lagoon'); // names are upper-case: empty
    if (r.ok) throw new Error('expected a refusal');
    expect(r.refusal.suggestions).toContainEqual({ key: 'name', value: 'BLUE LAGOON INVESTMENTS LIMITED', count: 1 });
    const scan = e.log.filter((q) => q.includes('CONTAINS $lv'));
    expect(scan).toHaveLength(1);
    expect(scan[0]).toMatch(/AS v LIMIT 2000\n/);
  });

  it('connect fetches more trails when duplicates crowd out the second path', async () => {
    // a -2x- b -2x- c -2x- d -2x- z: 16 trails share one node sequence; a 5-hop path is the second one.
    const e = openNative(':memory:');
    await e.query("UNWIND range(1, 5) AS i CREATE (:Entity {node_id: i, name: 'N' + toString(i)})");
    await e.query("UNWIND range(11, 14) AS i CREATE (:Officer {node_id: i, name: 'M' + toString(i)})");
    await e.query('MATCH (x:Entity), (y:Entity) WHERE y.node_id = x.node_id + 1 CREATE (x)-[:similar]->(y), (x)-[:similar]->(y)');
    await e.query('MATCH (a:Entity {node_id: 1}), (m:Officer {node_id: 11}) CREATE (m)-[:officer_of]->(a)');
    await e.query('MATCH (x:Officer), (y:Officer) WHERE y.node_id = x.node_id + 1 CREATE (x)-[:connected_to]->(y)');
    await e.query('MATCH (m:Officer {node_id: 14}), (z:Entity {node_id: 5}) CREATE (m)-[:officer_of]->(z)');
    const r = await new Cursor(e, await buildCatalog(e)).connect(1, 5);
    if (!r.ok) throw new Error(r.refusal.message);
    expect(r.paths.map((p) => p.nodes.map((n) => n.nodeId))).toEqual([
      [1, 2, 3, 4, 5],
      [1, 11, 12, 13, 14, 5],
    ]);
    expect(r.truncated).toBeUndefined();
  });

  it('many exact namesakes: the 50 best-connected, the total and a note', async () => {
    const e = counting(openNative(':memory:'));
    await e.query("UNWIND range(1, 60) AS i CREATE (:Officer {node_id: i, name: 'THE BEARER'})");
    await e.query("UNWIND range(100, 107) AS i CREATE (:Entity {node_id: i, name: 'E' + toString(i)})");
    // Officer i holds (i % 8) officer_of edges.
    await e.query('MATCH (o:Officer), (x:Entity) WHERE x.node_id - 100 < o.node_id % 8 CREATE (o)-[:officer_of]->(x)');
    const c = new Cursor(e, await buildCatalog(e));
    e.log.length = 0;
    const r = await c.find('THE BEARER');
    if (!r.ok) throw new Error(r.refusal.message);
    expect(r.hits).toHaveLength(50);
    expect(r.namesakeTotal).toBe(60);
    expect(r.note).toBe('60 nodes share this exact name; showing the 50 best-connected. Add a filter or a label to narrow it.');
    const want = Array.from({ length: 60 }, (_, i) => i + 1).sort((a, b) => (b % 8) - (a % 8) || a - b).slice(0, 50);
    expect(r.hits.map((h) => h.nodeId)).toEqual(want);
    // Ranked in the engine (ids and degrees only); details only for the 50.
    expect(e.log.some((q) => /ORDER BY degree DESC, nodeId ASC\nLIMIT 50$/.test(q))).toBe(true);
    const few = await c.find('THE BEARER', 'Officer', 3);
    expect(few.ok && few.hits.length).toBe(50);
  });

  it('refusal text shows a capped size as N+', async () => {
    const c = new Cursor(engine, cat, { sampleAbove: 2, sizeCap: 3 });
    expect((await c.start('Entity')).ok).toBe(true);
    expect((await c.hop('registered_address', 'out')).ok).toBe(true); // 6 addresses, counted to 3+
    const r = await c.filter('address', 'CONTAINS', 'zzz');
    if (r.ok) throw new Error('expected a refusal');
    expect(r.refusal.message).toContain('(3+)');
  });
});

describe('a frontier only a scan can find is scanned once per menu', () => {
  it('the facet pass collects node ids; hops and samples seek them by node_id', async () => {
    const e = counting(engine);
    const c = new Cursor(e, cat);
    expect((await c.start('Entity')).ok).toBe(true);
    e.log.length = 0;
    const r = await c.filter('name', 'CONTAINS', 'LAGOON');
    if (!r.ok) throw new Error(r.refusal.message);
    expect(r.menu.at.size).toBe(1);
    expect(e.log.filter((q) => q.includes('CONTAINS $p0'))).toHaveLength(1);
    expect(e.log.filter((q) => q.startsWith('UNWIND $ids AS id\nMATCH (n:Entity) WHERE n.node_id = id'))).toHaveLength(2);
    expect(r.menu.samples.map((s) => s.name)).toEqual(['BLUE LAGOON INVESTMENTS LIMITED']);
    expect(r.menu.hops.find((h) => h.type === 'officer_of')).toMatchObject({ dir: 'in', label: 'Officer', nodes: 1, edges: 3 });
  });
});

describe('capped frontiers', () => {
  /** 10 Officers on one hop from a single Entity: sizeCap 4 caps the hop frontier at "4+". */
  async function hubStore(): Promise<{ e: Engine; c: Catalog }> {
    const e = openNative(':memory:');
    await e.query("CREATE (:Entity {node_id: 1, name: 'HUB LTD'})");
    await e.query("UNWIND range(11, 20) AS i CREATE (:Officer {node_id: i, name: 'HARBOUR OFFICER ' + toString(i)})");
    await e.query('MATCH (o:Officer), (x:Entity {node_id: 1}) CREATE (o)-[:officer_of]->(x)');
    return { e, c: await buildCatalog(e, { enumMaxDistinct: 2 }) };
  }

  it('text counts read from a capped frontier are marked, and the walk records its size as a lower bound', async () => {
    const { e, c: hc } = await hubStore();
    const c = new Cursor(e, hc, { sampleAbove: 1, sizeCap: 4 });
    expect((await c.start('Entity')).ok).toBe(true);
    const hop = await c.hop('officer_of', 'in');
    if (!hop.ok) throw new Error(hop.refusal.message);
    expect(hop.menu.at).toMatchObject({ size: 4, sizeCapped: true });
    // The text scan reads 4 x sampleAbove = 4 rows: equal to the capped size, but the frontier holds 10.
    const r = await c.filter('name', '=', 'harbour');
    if (r.ok) throw new Error('expected a refusal');
    expect(r.refusal.message).toContain('(counts from the first 4 frontier nodes)');
    const s = c.state();
    expect(s.frontier).toBe(4);
    expect(s.frontierCapped).toBe(true);
    expect(s.steps.find((x) => x.op === 'hop')?.frontierCapped).toBe(true);
    expect(s.steps.find((x) => x.op === 'start')?.frontierCapped).toBeUndefined();
    // The ledger keeps the flag, so a capped size is never read back as an exact one.
    await ensureLedgerSchema(e);
    await recordWalk(e, { goal: 'harbour officers', method: 'ferrata', steps: s.steps, pattern: s.pattern, outcome: 'gave_up', ms: 1 });
    const rows = (await e.query('MATCH (st:Step) RETURN st.op AS op, st.frontier AS f, st.frontierCapped AS capped')).rows;
    expect(rows).toContainEqual({ op: 'hop', f: 4, capped: true });
    expect(rows).toContainEqual({ op: 'start', f: 1, capped: null });
  });
});
