import { beforeAll, describe, expect, it } from 'vitest';
import { buildCatalog, compile, Cursor, NameIndex, type Catalog, type Engine, type Menu, type Pattern } from '@ferrata/core';
import { openFixture } from './fixture/open';
// Test-only: small synthetic stores, through the workspace alias (as fixture/open.ts does).
import { openNative } from '@ferrata/engine-native';

let engine: Engine;
let cat: Catalog;

beforeAll(async () => {
  engine = await openFixture({ readOnly: true });
  cat = await buildCatalog(engine);
});

const cursor = (opts?: ConstructorParameters<typeof Cursor>[2]) => new Cursor(engine, cat, opts);

function menuOf(r: { ok: boolean; menu?: Menu; refusal?: unknown }): Menu {
  if (!r.ok || !r.menu) throw new Error(`expected ok, got ${JSON.stringify(r)}`);
  return r.menu;
}

function refusalOf(r: { ok: boolean; refusal?: { code: string; message: string; suggestions: unknown[] } }) {
  if (r.ok || !r.refusal) throw new Error(`expected a refusal, got ${JSON.stringify(r).slice(0, 300)}`);
  return r.refusal;
}

/** Counts every statement the cursor sends. */
function counting(inner: Engine): Engine & { log: string[] } {
  const log: string[] = [];
  return {
    ...inner,
    log,
    query: (cypher, params) => {
      log.push(cypher);
      return inner.query(cypher, params);
    },
  };
}

const canonical = (): Pattern => ({
  anchor: {
    v: 'i0', label: 'Intermediary',
    filters: [{ key: 'name', op: '=', value: 'MOSSACK FONSECA & CO.' }, { key: 'countries', op: '=', value: 'Panama' }],
  },
  hops: [{
    r: 'r1', type: 'intermediary_of', dir: 'out', relFilters: [],
    target: {
      v: 'e1', label: 'Entity',
      filters: [{ key: 'jurisdiction', op: '=', value: 'BVI' }, { key: 'status', op: '=', value: 'Shelf company' }],
    },
  }],
});

describe('cursor', () => {
  it('namesakes are all returned', async () => {
    const r = await cursor().find('MOSSACK FONSECA & CO.');
    if (!r.ok) throw new Error(r.refusal.message);
    expect(r.hits).toHaveLength(2);
    expect(r.hits.map((h) => h.nodeId)).toEqual([3001, 3002]);
    // Degree is every data edge (COUNT { (n)--() }): 6 intermediary_of + address + same_name_as, and 1 + same_name_as.
    expect(r.hits.map((h) => h.degree)).toEqual([8, 2]);
    expect(r.hits.every((h) => h.label === 'Intermediary' && h.name === 'MOSSACK FONSECA & CO.')).toBe(true);
    // The fixture's 6 and 1: the intermediary_of edges each namesake offers once focused.
    const edges: number[] = [];
    for (const h of r.hits) {
      const m = menuOf(await cursor().focus(h.nodeId));
      edges.push(m.hops.find((o) => o.type === 'intermediary_of' && o.dir === 'out')?.edges ?? 0);
    }
    expect(edges).toEqual([6, 1]);
  });

  it('namesakes survive a limit below their count', async () => {
    const r = await cursor().find('MOSSACK FONSECA & CO.', undefined, 1);
    if (!r.ok) throw new Error(r.refusal.message);
    expect(r.hits.map((h) => h.nodeId)).toEqual([3001, 3002]);
  });

  it('quotes are safe', async () => {
    const f = await cursor().find("O'BRIEN HOLDINGS");
    if (!f.ok) throw new Error(f.refusal.message);
    expect(f.hits).toHaveLength(1);
    expect(f.hits[0]!.nodeId).toBe(2001);
    const c = cursor();
    menuOf(await c.start('Officer'));
    const m = menuOf(await c.filter('name', '=', "O'BRIEN HOLDINGS"));
    expect(m.at.size).toBe(1);
    expect(c.state().cypher).not.toContain('BRIEN');
  });

  it('ampersands, unicode and Lucene syntax are inert', async () => {
    const a = await cursor().find('SVEN ÅBERG');
    if (!a.ok) throw new Error(a.refusal.message);
    expect(a.hits.map((h) => h.nodeId)).toEqual([2007]);
    const c = cursor();
    menuOf(await c.start('Officer'));
    expect(menuOf(await c.filter('name', '=', 'SVEN ÅBERG')).at.size).toBe(1);
    for (const text of ['ALPHA*', 'name:ALPHA', '(MOSSACK', 'AL-SAYED', 'x AND OR NOT y', '"MOSSACK FONSECA"', '\\', '&&', '+++']) {
      const r = await cursor().find(text);
      expect(r.ok).toBe(true);
    }
    const w = await cursor().find('ALPHA*');
    if (!w.ok) throw new Error(w.refusal.message);
    expect(w.hits.map((h) => h.name)).toEqual(['ALPHA TRUST SERVICES']);
  });

  it('without the fulltext index, exact names are still found; other engine errors still throw', async () => {
    const noIndex: Engine = {
      ...engine,
      query: (cypher, params) =>
        cypher.includes('ferrata_names') ? Promise.reject(new Error('IndexDoesNotExist: ferrata_names')) : engine.query(cypher, params),
    };
    const r = await new Cursor(noIndex, cat).find('MOSSACK FONSECA & CO.');
    if (!r.ok) throw new Error(r.refusal.message);
    expect(r.hits.map((h) => [h.nodeId, h.degree])).toEqual([[3001, 8], [3002, 2]]);
    const broken: Engine = { ...engine, query: () => Promise.reject(new Error('disk on fire')) };
    await expect(new Cursor(broken, cat).find('MOSSACK')).rejects.toThrow('disk on fire');
  });

  it('real value accepted', async () => {
    const c = cursor();
    menuOf(await c.start('Entity'));
    const m = menuOf(await c.filter('jurisdiction', '=', 'BVI'));
    expect(m.at.size).toBe(5);
  });

  it('description value is redirected', async () => {
    const c = cursor();
    menuOf(await c.start('Entity'));
    const r = refusalOf(await c.filter('jurisdiction', '=', 'British Virgin Islands'));
    expect(r.code).toBe('unknown_value');
    expect(r.suggestions).toContainEqual({ key: 'jurisdiction', value: 'BVI', count: 5 });
    expect(r.message).toContain('jurisdiction_description');
  });

  it('case near-miss', async () => {
    const c = cursor();
    menuOf(await c.start('Entity'));
    const r = refusalOf(await c.filter('jurisdiction', '=', 'bvi'));
    expect(r.code).toBe('unknown_value');
    expect((r.suggestions[0] as { value: unknown }).value).toBe('BVI');
    const s = refusalOf(await c.filter('jurisdiction', '=', 'BVI '));
    expect(s.code).toBe('unknown_value');
    expect(s.suggestions[0]).toEqual({ key: 'jurisdiction', value: 'BVI', count: 5 });
  });

  it('near-miss inside a filtered frontier counts only that frontier', async () => {
    const c = cursor();
    menuOf(await c.start('Entity'));
    menuOf(await c.filter('status', '=', 'Shelf company'));
    const r = refusalOf(await c.filter('jurisdiction', '=', 'British Virgin Islands'));
    expect(r.code).toBe('unknown_value');
    expect(r.suggestions).toContainEqual({ key: 'jurisdiction', value: 'BVI', count: 3 });
  });

  it('empty frontier refused', async () => {
    const c = cursor();
    menuOf(await c.start('Entity'));
    menuOf(await c.filter('status', '=', 'Shelf company'));
    const before = c.state().pattern;
    const r = refusalOf(await c.filter('status', '=', 'Active'));
    expect(r.code).toBe('empty_frontier');
    expect(c.state().pattern).toEqual(before);
    expect(r.suggestions).toContainEqual({ key: 'status', value: 'Shelf company', count: 5 });
    // `<>` a real value the frontier lacks would drop only the nodes without the key: the refusal says so.
    const ne = refusalOf(await c.filter('status', '<>', 'Active'));
    expect(ne.code).toBe('unknown_value');
    expect(ne.message).toContain('removes only the nodes without status');
  });

  it('wrong direction', async () => {
    const c = cursor();
    menuOf(await c.start('Entity'));
    const r = refusalOf(await c.hop('intermediary_of', 'out'));
    expect(r.code).toBe('wrong_direction');
    expect(r.message).toContain("dir='in'");
  });

  it('invented rel', async () => {
    const c = cursor();
    menuOf(await c.start('Entity'));
    const r = refusalOf(await c.hop('INCORPORATED_IN', 'out'));
    expect(r.code).toBe('unknown_rel');
    const types = r.suggestions.map((s) => (s as { type: string }).type);
    expect(types).toEqual(expect.arrayContaining(['intermediary_of', 'officer_of', 'registered_address']));
  });

  it('menu bounded', async () => {
    const m = menuOf(await cursor().start('Entity'));
    expect(JSON.stringify(m).length).toBeLessThanOrEqual(6000);
    expect(m.at).toEqual({ v: 'e0', label: 'Entity', size: 10 });
    // Every key of the label (node_id aside) is listed.
    expect(m.props.map((p) => p.key).sort()).toEqual(cat.props.filter((p) => p.ownerKind === 'node' && p.owner === 'Entity' && p.key !== 'node_id').map((p) => p.key).sort());
    for (const p of m.props) expect((p.top ?? []).length).toBeLessThanOrEqual(8);
    const nodes = m.hops.map((h) => h.nodes);
    expect(nodes).toEqual([...nodes].sort((a, b) => b - a));
    expect(m.hops.every((h) => h.approx === true)).toBe(true);
  });

  it('answer compiles and runs', async () => {
    const c = cursor();
    menuOf(await c.start('Intermediary'));
    menuOf(await c.filter('name', '=', 'MOSSACK FONSECA & CO.'));
    menuOf(await c.filter('countries', '=', 'Panama'));
    menuOf(await c.hop('intermediary_of', 'out'));
    menuOf(await c.filter('jurisdiction', '=', 'BVI'));
    menuOf(await c.filter('status', '=', 'Shelf company'));
    const spec = { return: [{ v: 'e1', agg: 'count' as const }] };
    const r = await c.answer(spec);
    if (!r.ok) throw new Error(r.refusal.message);
    const expected = compile(canonical(), spec);
    expect(r.result.cypher).toBe(expected.cypher);
    expect(r.result.params).toEqual(expected.params);
    expect(r.result.columns).toEqual(['count_e1']);
    expect(r.result.rows).toEqual([{ count_e1: 3 }]);
    expect(r.result.profile).not.toBeNull();
  });

  it('back restores', async () => {
    const c = cursor();
    menuOf(await c.start('Entity'));
    menuOf(await c.filter('jurisdiction', '=', 'BVI'));
    const before = c.state();
    menuOf(await c.hop('officer_of', 'in'));
    expect(c.state().cypher).not.toBe(before.cypher);
    const m = menuOf(await c.back());
    expect(c.state().cypher).toBe(before.cypher);
    expect(c.state().frontier).toBe(5);
    expect(m.at.size).toBe(5);
  });

  it('connect finds path', async () => {
    const r = await cursor().connect(2001, 3001);
    if (!r.ok) throw new Error(r.refusal.message);
    expect(r.paths.length).toBeGreaterThan(0);
    const p = r.paths[0]!;
    expect(p.nodes.length).toBeGreaterThanOrEqual(2);
    expect(p.nodes[0]!.nodeId).toBe(2001);
    expect(p.nodes.at(-1)!.nodeId).toBe(3001);
    expect(p.rels).toHaveLength(p.nodes.length - 1);
    expect(r.paths.length).toBeLessThanOrEqual(3);
    const one = await cursor().connect(2001, 3001, { k: 1, maxHops: 2 });
    if (!one.ok) throw new Error(one.refusal.message);
    expect(one.paths).toHaveLength(1);
    expect(one.paths[0]!.rels).toEqual(['officer_of', 'intermediary_of']);
  });
});

describe('cursor refusals carry fix-its', () => {
  it('ops before a walk are refused, never thrown', async () => {
    const c = cursor();
    for (const r of [await c.look(), await c.filter('name', '=', 'x'), await c.hop('officer_of', 'in'), await c.back(), await c.filterRel('link', '=', 'x')]) {
      expect(refusalOf(r).code).toBe('no_walk');
    }
    expect(refusalOf(await c.answer({ return: [{ v: 'e0' }] })).code).toBe('no_walk');
  });

  it('malformed args are bad_args', async () => {
    const c = cursor();
    menuOf(await c.start('Entity'));
    const bad = [
      await c.filter(42 as never, '=', 'BVI'),
      await c.filter('jurisdiction', 'LIKE' as never, 'BVI'),
      await c.filter('jurisdiction', 'IN', 'BVI'),
      await c.filter('jurisdiction', '=', ['BVI'] as never),
      await c.filter('jurisdiction', '='),
      await c.filter('node_id', '=', '1001'),
      await c.filter('incorporation_date', '>', '01-JAN-2006'),
      await c.hop('officer_of', 'sideways' as never),
      await c.focus(1.5),
    ];
    for (const r of bad) expect(refusalOf(r).code).toBe('bad_args');
    for (const r of [await c.find(''), await c.find('x', undefined, 0), await c.connect(2001, 2001), await c.connect(2001, 'x' as never)]) {
      expect(refusalOf(r).code).toBe('bad_args');
    }
  });

  it('unknown label and key get the real names', async () => {
    const c = cursor();
    const l = refusalOf(await c.start('entity'));
    expect(l.code).toBe('unknown_label');
    expect((l.suggestions[0] as { label: string }).label).toBe('Entity');
    menuOf(await c.start('Entity'));
    const k = refusalOf(await c.filter('Jurisdiction', '=', 'BVI'));
    expect(k.code).toBe('unknown_key');
    expect((k.suggestions[0] as { key: string }).key).toBe('jurisdiction');
  });

  it('date strings get their real format', async () => {
    const c = cursor();
    menuOf(await c.start('Entity'));
    const r = refusalOf(await c.filter('incorporation_date', '=', '2006-01-10'));
    expect(r.code).toBe('unknown_value');
    expect(r.suggestions[0]).toEqual({ key: 'incorporation_date', value: '10-JAN-2006', count: 1 });
    expect(menuOf(await c.filter('incorporation_date', 'CONTAINS', '-2006')).at.size).toBe(2);
  });

  it('text values: label-present but frontier-absent is empty_frontier, invented is unknown_value', async () => {
    const c = cursor();
    menuOf(await c.start('Entity'));
    menuOf(await c.filter('jurisdiction', '=', 'SAM'));
    expect(refusalOf(await c.filter('incorporation_date', '=', '10-JAN-2006')).code).toBe('empty_frontier');
    expect(refusalOf(await c.filter('incorporation_date', '=', '10-JAN-1906')).code).toBe('unknown_value');
    const cs = refusalOf(await c.filter('name', 'CONTAINS', 'pacific'));
    expect(cs.code).toBe('empty_frontier');
    expect(cs.suggestions).toContainEqual({ key: 'name', value: 'SAMOA PACIFIC VENTURES LIMITED', count: 1 });
  });

  it('text keys (as on the full store) are grounded by case, substring and fulltext', async () => {
    const textCat = await buildCatalog(engine, { enumMaxDistinct: 4 });
    expect(textCat.props.find((p) => p.owner === 'Entity' && p.key === 'name')?.kind).toBe('text');
    const c = new Cursor(engine, textCat);
    const m = menuOf(await c.start('Entity'));
    expect(m.props.find((p) => p.key === 'name')?.examples?.length).toBeGreaterThan(0);
    const ci = refusalOf(await c.filter('name', '=', 'golden harbour ltd.'));
    expect(ci.code).toBe('unknown_value');
    expect(ci.suggestions[0]).toEqual({ key: 'name', value: 'GOLDEN HARBOUR LTD.', count: 1 });
    const words = refusalOf(await c.filter('name', '=', 'HARBOUR GOLDEN'));
    expect(words.suggestions).toContainEqual({ key: 'name', value: 'GOLDEN HARBOUR LTD.', count: 1 });
    menuOf(await c.filter('jurisdiction', '=', 'SAM'));
    expect(refusalOf(await c.filter('name', '=', 'GOLDEN HARBOUR LTD.')).code).toBe('empty_frontier');
    expect(menuOf(await c.filter('name', '=', 'CORAL SEA MANAGEMENT LIMITED')).at.size).toBe(1);
  });

  it('hop must be in the menu and names its target when ambiguous', async () => {
    const c = cursor();
    menuOf(await c.start('Officer'));
    const amb = refusalOf(await c.hop('officer_of', 'out'));
    expect(amb.code).toBe('bad_args');
    expect(amb.suggestions.map((s) => (s as { label: string }).label).sort()).toEqual(['Entity', 'Other']);
    expect(menuOf(await c.hop('officer_of', 'out', 'Other')).at.size).toBe(1);
    const c2 = cursor();
    menuOf(await c2.start('Entity'));
    menuOf(await c2.filter('jurisdiction', '=', 'PMA'));
    const none = refusalOf(await c2.hop('similar', 'out'));
    expect(none.code).toBe('empty_frontier');
    const wrongTarget = refusalOf(await c2.hop('officer_of', 'in', 'Address'));
    expect(wrongTarget.code).toBe('unknown_rel');
  });

  it('the edge a node was reached by is not offered as its next hop', async () => {
    // 1008 -same_company_as-> 1005 is 1005's only same_company_as edge; one MATCH cannot reuse it.
    const c = cursor();
    menuOf(await c.focus(1008));
    const m = menuOf(await c.hop('same_company_as', 'out'));
    expect(m.at.size).toBe(1);
    expect(m.hops.some((h) => h.type === 'same_company_as')).toBe(false);
    expect(refusalOf(await c.hop('same_company_as', 'in')).code).toBe('empty_frontier');
    // An address reached by several entities: each arrival edge is free for the other rows.
    // Shared: 4002 (1001, 1002, 1007), 4007 (1003, 1004), 4003 (1005, 1009); 4001/4006/4009 have one entity.
    const d = cursor();
    menuOf(await d.start('Entity'));
    const a = menuOf(await d.hop('registered_address', 'out'));
    expect(a.at.size).toBe(6);
    expect(a.hops.find((h) => h.type === 'registered_address' && h.dir === 'in' && h.label === 'Entity')).toMatchObject({ nodes: 3, edges: 7 });
    expect(menuOf(await d.hop('registered_address', 'in', 'Entity')).at.size).toBe(7);
  });

  it('filterRel is grounded on the last hop', async () => {
    const c = cursor();
    menuOf(await c.start('Entity'));
    expect(refusalOf(await c.filterRel('link', '=', 'shareholder of')).code).toBe('bad_args');
    const m = menuOf(await c.hop('officer_of', 'in'));
    expect(m.at.label).toBe('Officer');
    expect(menuOf(await c.filterRel('link', '=', 'shareholder of')).at.size).toBe(11);
    const r = refusalOf(await c.filterRel('link', '=', 'Shareholder Of'));
    expect(r.code).toBe('unknown_value');
    expect(r.suggestions[0]).toEqual({ key: 'link', value: 'shareholder of', count: 11 });
    expect(refusalOf(await c.filterRel('role', '=', 'x')).code).toBe('unknown_key');
  });

  it('focus narrows to a real node or refuses', async () => {
    const c = cursor();
    const m = menuOf(await c.focus(3001));
    expect(m.at).toEqual({ v: 'i0', label: 'Intermediary', size: 1 });
    expect(refusalOf(await c.focus(1001)).code).toBe('not_in_frontier');
    expect(refusalOf(await cursor().focus(999999)).code).toBe('not_in_frontier');
    const h = menuOf(await c.hop('intermediary_of', 'out'));
    expect(h.at.size).toBe(6);
    expect(menuOf(await c.focus(1004)).at.size).toBe(1);
  });

  it('answer validates vars and keys', async () => {
    const c = cursor();
    menuOf(await c.start('Entity'));
    for (const spec of [{ return: [{ v: 'o1' }] }, { return: [{ v: 'e0', key: 'country' }] }, { return: [] }, { return: [{ v: 'e0', key: 'name', agg: 'sum' as const }] }]) {
      expect(refusalOf(await c.answer(spec)).code).toBe('bad_answer');
    }
    const ok = await c.answer({ return: [{ v: 'e0', key: 'jurisdiction' }, { v: 'e0', agg: 'count', as: 'n' }], orderBy: [{ item: 1, desc: true }] });
    if (!ok.ok) throw new Error(ok.refusal.message);
    expect(ok.result.columns).toEqual(['e0_jurisdiction', 'n']);
    expect(ok.result.rows[0]).toEqual({ e0_jurisdiction: 'BVI', n: 5 });
  });

  it('records every step', async () => {
    const c = cursor({ goal: 'BVI shelf companies of Mossack Fonseca' });
    menuOf(await c.start('Entity'));
    refusalOf(await c.filter('jurisdiction', '=', 'bvi'));
    menuOf(await c.filter('jurisdiction', '=', 'BVI'));
    const s = c.state();
    expect(s.goal).toBe('BVI shelf companies of Mossack Fonseca');
    expect(s.steps.map((x) => [x.i, x.op, x.ok, x.refusal ?? null, x.frontier])).toEqual([
      [0, 'start', true, null, 10],
      [1, 'filter', false, 'unknown_value', 10],
      [2, 'filter', true, null, 5],
    ]);
    expect(s.steps[2]!.menuSize).toBeGreaterThan(0);
    expect(s.steps[2]!.sawNodeIds.length).toBeGreaterThan(0);
    expect(s.frontier).toBe(5);
  });
});

describe('look() cost', () => {
  it('an unfiltered label is served from the catalog: zero queries', async () => {
    const e = counting(engine);
    const c = new Cursor(e, cat);
    const s = menuOf(await c.start('Entity'));
    const m = menuOf(await c.look());
    expect(e.log).toEqual([]);
    expect(s).toEqual(m);
    expect(m.samples.map((x) => x.nodeId)).toEqual(cat.samples!.Entity!.map((x) => x.nodeId));
    expect(m.samples[0]!.degree).toBeGreaterThanOrEqual(m.samples.at(-1)!.degree);
  });

  it('a catalog without samples falls back to one LIMIT query, never an aggregate', async () => {
    const e = counting(engine);
    const old: Catalog = { ...cat, samples: undefined };
    menuOf(await new Cursor(e, old).start('Entity'));
    expect(e.log).toHaveLength(1);
    expect(e.log[0]).toMatch(/LIMIT 5$/);
    expect(e.log[0]).not.toMatch(/count\(|ORDER BY/i);
  });

  it('a goal ranks unfiltered samples by the name index (one node_id lookup), never the fulltext index', async () => {
    const goal = 'which companies did the LAGOON people set up';
    const names = await NameIndex.build(engine, cat.labels.map((l) => l.name));
    const e = counting(engine);
    const m = menuOf(await new Cursor(e, cat, { goal, names }).start('Entity'));
    expect(m.samples[0]!.name).toBe('BLUE LAGOON INVESTMENTS LIMITED');
    expect(e.log).toHaveLength(1);
    expect(e.log[0]).toMatch(/^UNWIND \$ids AS id\nMATCH \(n:Entity\) WHERE n\.node_id = id/);
    // Without a built index the goal costs nothing: catalog samples, zero queries.
    const f = counting(engine);
    const plain = menuOf(await new Cursor(f, cat, { goal }).start('Entity'));
    expect(f.log).toEqual([]);
    expect(plain.samples.map((x) => x.nodeId)).toEqual(cat.samples!.Entity!.map((x) => x.nodeId));
  });

  it('a filtered frontier takes at most 3 queries', async () => {
    const e = counting(engine);
    const c = new Cursor(e, cat);
    menuOf(await c.start('Entity'));
    menuOf(await c.filter('jurisdiction', '=', 'BVI'));
    e.log.length = 0;
    const m = menuOf(await c.look());
    expect(e.log.length).toBeLessThanOrEqual(3);
    expect(m.at.size).toBe(5);
    expect(m.props.find((p) => p.key === 'status')?.top).toEqual([
      { value: 'Shelf company', count: 3 },
      { value: 'Active', count: 2 },
    ]);
    const off = m.hops.find((h) => h.type === 'officer_of' && h.dir === 'in');
    expect(off).toMatchObject({ label: 'Officer', nodes: 5 });
    expect(off?.approx).toBeUndefined();
    expect(off?.relProps.find((r) => r.key === 'link')?.top[0]).toEqual({ value: 'director of', count: 6 });
  });

  it('a huge catalog still yields a bounded menu, with no scan', async () => {
    const big: Catalog = {
      builtAt: 'x',
      labels: [{ name: 'Entity', count: 802817 }, ...Array.from({ length: 30 }, (_, i) => ({ name: `L${i}`, count: 1000 + i }))],
      relTypes: Array.from({ length: 60 }, (_, i) => ({ type: `rel_type_number_${i}`, from: i % 2 ? 'Entity' : `L${i % 30}`, to: i % 2 ? `L${i % 30}` : 'Entity', count: 100000 - i })),
      props: [
        ...Array.from({ length: 40 }, (_, i) => ({
          ownerKind: 'node' as const, owner: 'Entity', key: `key_${i}`, type: 'STRING', fill: 1 - i / 100, distinct: 25, kind: 'enum' as const,
          top: Array.from({ length: 25 }, (_, j) => ({ value: `a fairly long enum value number ${j} for key ${i}`, count: 1000 - j })),
        })),
        ...Array.from({ length: 60 }, (_, i) => ({
          ownerKind: 'rel' as const, owner: `rel_type_number_${i}`, key: 'valid_until', type: 'STRING', fill: 1, distinct: 9, kind: 'enum' as const,
          top: Array.from({ length: 9 }, (_, j) => ({ value: `The Offshore Leaks data is current through ${2010 + j}`, count: 500 - j })),
        })),
      ],
    };
    const log: string[] = [];
    const fake: Engine = {
      kind: 'native',
      readOnly: true,
      query: async (cypher) => {
        log.push(cypher);
        return { columns: ['id', 'name', 'd'], rows: Array.from({ length: 5 }, (_, i) => ({ id: i, name: `SAMPLE ${'X'.repeat(200)}`, d: i })) };
      },
      close: async () => {},
    };
    const m = menuOf(await new Cursor(fake, big).start('Entity'));
    expect(JSON.stringify(m).length).toBeLessThanOrEqual(6000);
    expect(m.at.size).toBe(802817);
    expect(log.length).toBeLessThanOrEqual(1);
    expect(log.every((q) => /LIMIT \d+/.test(q) && !/count\(/i.test(q))).toBe(true);
    const tight = menuOf(await new Cursor(fake, big, { maxMenuChars: 2500 }).start('Entity'));
    expect(JSON.stringify(tight).length).toBeLessThanOrEqual(2500);
  });
});

describe('grounding on real-shaped data', () => {
  /** The countries trap: `countries` also holds 'British Virgin Islands', on PMA entities too. */
  async function trapStore(): Promise<{ e: Engine; c: Catalog }> {
    const e = openNative(':memory:');
    const rows: [number, string, string, string][] = [
      [1, 'BVI', 'British Virgin Islands', 'British Virgin Islands'],
      [2, 'BVI', 'British Virgin Islands', 'British Virgin Islands'],
      [3, 'BVI', 'British Virgin Islands', 'Hong Kong'],
      [4, 'BVI', 'British Virgin Islands', 'Switzerland'],
      [5, 'PMA', 'Panama', 'British Virgin Islands'],
      [6, 'PMA', 'Panama', 'British Virgin Islands'],
      [7, 'PMA', 'Panama', 'British Virgin Islands'],
      [8, 'SAM', 'Samoa', 'Samoa'],
    ];
    for (const [id, j, jd, co] of rows) {
      await e.query('CREATE (:Entity {node_id: $id, name: $n, jurisdiction: $j, jurisdiction_description: $jd, countries: $co})', { id, n: `E${id}`, j, jd, co });
    }
    return { e, c: await buildCatalog(e) };
  }

  it('the sibling key named after the key wins over a looser one, and counts are the frontier counts', async () => {
    const { e, c: tc } = await trapStore();
    const c = new Cursor(e, tc);
    menuOf(await c.start('Entity'));
    const r = refusalOf(await c.filter('jurisdiction', '=', 'British Virgin Islands'));
    expect(r.code).toBe('unknown_value');
    expect(r.suggestions).toEqual([{ key: 'jurisdiction', value: 'BVI', count: 4 }]);
    expect(r.message).toContain('jurisdiction_description');
    // Inside a filtered frontier the count is that frontier's.
    menuOf(await c.filter('countries', '=', 'British Virgin Islands'));
    const f = refusalOf(await c.filter('jurisdiction', '=', 'British Virgin Islands'));
    expect(f.suggestions).toEqual([{ key: 'jurisdiction', value: 'BVI', count: 2 }]);
    expect(menuOf(await c.filter('jurisdiction', '=', 'BVI')).at.size).toBe(2);
  });

  it('a case-only near miss skips the sibling scan', async () => {
    const { e, c: tc } = await trapStore();
    const ce = counting(e);
    const c = new Cursor(ce, tc);
    menuOf(await c.start('Entity'));
    const r = refusalOf(await c.filter('jurisdiction', '=', 'bvi'));
    expect(r.suggestions[0]).toEqual({ key: 'jurisdiction', value: 'BVI', count: 4 });
    expect(ce.log).toEqual([]); // whole label, complete catalog list: no query at all
  });

  it('fulltext name suggestions are kept only if the frontier has them, with frontier counts', async () => {
    const textCat = await buildCatalog(engine, { enumMaxDistinct: 4 });
    const c = new Cursor(engine, textCat);
    menuOf(await c.start('Entity'));
    menuOf(await c.filter('jurisdiction', '=', 'SAM'));
    const r = refusalOf(await c.filter('name', '=', 'HARBOUR GOLDEN'));
    expect(r.code).toBe('unknown_value');
    expect(r.suggestions.map((x) => (x as { value: string }).value)).not.toContain('GOLDEN HARBOUR LTD.');
    for (const sg of r.suggestions as { value: string }[]) {
      expect(menuOf(await c.filter('name', '=', sg.value)).at.size).toBeGreaterThan(0);
      menuOf(await c.back());
    }
    const w = refusalOf(await c.filter('name', '=', 'PACIFIC VENTURES SAMOA'));
    expect(w.suggestions[0]).toEqual({ key: 'name', value: 'SAMOA PACIFIC VENTURES LIMITED', count: 1 });
  });

  it('grounding queries read keys statically, with DISTINCT only after a hop', async () => {
    const e = counting(engine);
    const c = new Cursor(e, cat);
    menuOf(await c.start('Entity'));
    menuOf(await c.filter('status', '=', 'Shelf company'));
    e.log.length = 0;
    refusalOf(await c.filter('jurisdiction', '=', 'British Virgin Islands'));
    refusalOf(await c.filter('jurisdiction', '=', 'Narnia'));
    refusalOf(await c.filter('incorporation_date', '=', '2006-01-10'));
    const grounding = e.log.filter((q) => / AS x\b/.test(q));
    expect(grounding.length).toBeGreaterThan(2);
    for (const q of grounding) {
      expect(q).not.toMatch(/x\[|\$fk/);
      expect(q).not.toContain('DISTINCT');
    }
    // The condition sits in the MATCH's WHERE, where a property index can serve it.
    expect(e.log.some((q) => /WHERE e0\.status = \$p0 AND \(e0\.incorporation_date IN \$fvals\)/.test(q))).toBe(true);
    // A value no Entity has (the catalog's complete list says so) is refused without reading the frontier.
    e.log.length = 0;
    refusalOf(await c.filter('jurisdiction', '=', 'Narnia'));
    expect(e.log.some((q) => /jurisdiction IN \$fvals/.test(q))).toBe(false);
    // A value the label has but this frontier lacks. One `=` value: the empty candidate itself shows it, no
    // presence scan; an IN list: one presence statement that stops once every value is seen.
    e.log.length = 0;
    expect(refusalOf(await c.filter('status', '=', 'Active')).code).toBe('empty_frontier');
    expect(e.log.some((q) => /RETURN DISTINCT (x|e0)\.status/.test(q))).toBe(false);
    e.log.length = 0;
    expect(refusalOf(await c.filter('status', 'IN', ['Active'])).code).toBe('empty_frontier');
    expect(e.log.some((q) => /RETURN DISTINCT e0\.status AS v\nLIMIT 1$/.test(q))).toBe(true);
    menuOf(await c.hop('officer_of', 'in'));
    e.log.length = 0;
    refusalOf(await c.filterRel('link', '=', 'Shareholder Of'));
    expect(e.log.some((q) => q.includes('WITH DISTINCT r1 AS x'))).toBe(true);
    for (const q of e.log) expect(q).not.toMatch(/x\[|\$fk/);
  });
});

describe('large frontiers', () => {
  it('above sampleAbove: facets and samples from a sample, catalog hops, and three queries', async () => {
    const e = counting(engine);
    const c = new Cursor(e, cat, { sampleAbove: 4, sizeCap: 10 });
    menuOf(await c.start('Entity'));
    const m = menuOf(await c.filter('status', '=', 'Active')); // 1004, 1005, 1007, 1008, 1010
    expect(m.at).toEqual({ v: 'e0', label: 'Entity', size: 5 });
    expect(m.sampled).toEqual({ of: 5, used: 4 });
    expect(m.props.length).toBeGreaterThan(0);
    // A sampled menu says so once (m.sampled), not on every key.
    expect(m.props.every((p) => !('approx' in p))).toBe(true);
    expect(m.hops.length).toBeGreaterThan(0);
    expect(m.hops.every((h) => h.approx === true)).toBe(true);
    e.log.length = 0;
    menuOf(await c.look());
    expect(e.log.length).toBeLessThanOrEqual(3);
    // A catalog hop this frontier lacks (no Active entity is a `similar` source) is refused; the walk stays.
    const before = c.state().pattern;
    expect(refusalOf(await c.hop('similar', 'out')).code).toBe('empty_frontier');
    expect(c.state().pattern).toEqual(before);
    expect(menuOf(await c.hop('similar', 'in')).at.size).toBe(1);
  });

  it('sizes are counted up to sizeCap, or read exactly from the catalog for one enum filter', async () => {
    const c = new Cursor(engine, cat, { sampleAbove: 2, sizeCap: 3 });
    menuOf(await c.start('Entity'));
    const m = menuOf(await c.hop('registered_address', 'out')); // 6 addresses
    expect(m.at).toEqual({ v: 'a1', label: 'Address', size: 3, sizeCapped: true });
    expect(m.sampled).toEqual({ of: 3, used: 2 });
    expect(c.state().frontier).toBe(3);
    const e = counting(engine);
    const d = new Cursor(e, cat, { sampleAbove: 2, sizeCap: 3 });
    menuOf(await d.start('Entity'));
    e.log.length = 0;
    const exact = menuOf(await d.filter('status', '=', 'Active'));
    expect(exact.at).toEqual({ v: 'e0', label: 'Entity', size: 5 });
    expect(exact.sampled).toEqual({ of: 5, used: 2 });
    expect(e.log.some((q) => /LIMIT 4\nRETURN count/.test(q))).toBe(false);
  });

  it('default thresholds on a 25,000-node frontier: sampled at 5,000, text keys never grouped', async () => {
    const e = openNative(':memory:');
    await e.query(
      "UNWIND range(1, 25000) AS i CREATE (:Entity {node_id: i, name: 'COMPANY ' + toString(i), " +
        "jurisdiction: CASE i % 3 WHEN 0 THEN 'BVI' WHEN 1 THEN 'SAM' ELSE 'PMA' END, incorporation_date: '10-JAN-' + toString(1990 + i % 30)})",
    );
    await e.query("UNWIND range(1, 50) AS i CREATE (:Officer {node_id: 100000 + i, name: 'OFFICER ' + toString(i)})");
    await e.query('MATCH (o:Officer), (n:Entity) WHERE n.node_id = o.node_id - 100000 CREATE (o)-[:officer_of {link: \'director of\'}]->(n)');
    const big = await buildCatalog(e);
    const nameInfo = big.props.find((p) => p.owner === 'Entity' && p.key === 'name');
    expect(nameInfo?.kind).toBe('text');
    const ce = counting(e);
    const c = new Cursor(ce, big);
    menuOf(await c.start('Entity'));
    ce.log.length = 0;
    const m = menuOf(await c.filter('jurisdiction', 'IN', ['BVI', 'SAM', 'PMA']));
    expect(ce.log.length).toBeLessThanOrEqual(3);
    expect(m.at.size).toBe(25000);
    expect(m.sampled).toEqual({ of: 25000, used: 5000 });
    expect(m.props.find((p) => p.key === 'name')?.examples).toEqual(nameInfo!.top.slice(0, 3).map((t) => t.value));
    expect(m.props.find((p) => p.key === 'jurisdiction')?.top?.reduce((a, t) => a + t.count, 0)).toBe(5000);
    expect(JSON.stringify(m).length).toBeLessThanOrEqual(6000);
    for (const q of ce.log) expect(q).not.toMatch(/collect\(n\.name\)|n\[k\]/);
    const o = menuOf(await c.hop('officer_of', 'in'));
    expect(o.at.size).toBe(50);
    expect(o.sampled).toBeUndefined();
  }, 60_000);
});
