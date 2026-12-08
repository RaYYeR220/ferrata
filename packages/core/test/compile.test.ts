import { describe, expect, it } from 'vitest';
import { compile, frontierCypher, varFor, type Pattern } from '@ferrata/core';
import { openFixture } from './fixture/open';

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

describe('compile', () => {
  it('compiles the canonical walk', () => {
    const { cypher, params } = compile(canonical(), { return: [{ v: 'e1', agg: 'count' }] });
    expect(cypher).toBe(
      'MATCH (i0:Intermediary)-[r1:intermediary_of]->(e1:Entity)\n' +
        'WHERE i0.name = $p0 AND i0.countries = $p1 AND e1.jurisdiction = $p2 AND e1.status = $p3\n' +
        'RETURN count(e1) AS count_e1',
    );
    expect(params).toEqual({ p0: 'MOSSACK FONSECA & CO.', p1: 'Panama', p2: 'BVI', p3: 'Shelf company' });
  });

  it('incoming hop', () => {
    const p: Pattern = {
      anchor: { v: 'e0', label: 'Entity', filters: [] },
      hops: [{ r: 'r1', type: 'officer_of', dir: 'in', relFilters: [], target: { v: 'o1', label: 'Officer', filters: [] } }],
    };
    expect(compile(p).cypher.split('\n')[0]).toBe('MATCH (e0:Entity)<-[r1:officer_of]-(o1:Officer)');
  });

  it('rel filter', () => {
    const p = canonical();
    p.hops[0]!.relFilters = [{ key: 'link', op: '=', value: 'shareholder of' }];
    const { cypher, params } = compile(p);
    expect(cypher).toContain('r1.link = $p2');
    expect(params.p2).toBe('shareholder of');
  });

  it('deterministic', () => {
    expect(compile(canonical()).cypher).toBe(compile(canonical()).cypher);
  });

  it('values never inlined', () => {
    const p = canonical();
    p.anchor.filters = [{ key: 'name', op: '=', value: "O'BRIEN" }];
    const { cypher, params } = compile(p);
    expect(cypher).not.toContain('BRIEN');
    expect(Object.values(params)).toContain("O'BRIEN");
  });

  it('answer with order and limit', () => {
    const { cypher } = compile(canonical(), {
      return: [{ v: 'o1', key: 'name' }, { v: 'e1', agg: 'count', as: 'n' }],
      orderBy: [{ item: 1, desc: true }],
      limit: 5,
    });
    expect(cypher.endsWith('RETURN o1.name AS o1_name, count(e1) AS n\nORDER BY n DESC\nLIMIT 5')).toBe(true);
  });

  it('null ops take no param, IN takes an array, focus uses node_id', () => {
    const p = canonical();
    p.anchor = { v: 'i0', label: 'Intermediary', nodeId: 3001, filters: [{ key: 'x', op: 'IS NULL' }] };
    p.hops[0]!.target.filters = [{ key: 'status', op: 'IN', value: ['A', 'B'] }, { key: 'y', op: 'IS NOT NULL' }];
    const { cypher, params } = compile(p);
    expect(cypher).toContain('WHERE i0.node_id = $p0 AND i0.x IS NULL AND e1.status IN $p1 AND e1.y IS NOT NULL');
    expect(params).toEqual({ p0: 3001, p1: ['A', 'B'] });
  });

  it('quotes odd identifiers and varFor names', () => {
    const p = canonical();
    p.anchor.filters = [{ key: 'first name', op: '=', value: 'a' }];
    expect(compile(p).cypher).toContain('i0.`first name` = $p0');
    expect(varFor('Entity', 1)).toBe('e1');
    expect(varFor('Other', 2)).toBe('x2');
    expect(varFor('Widget', 0)).toBe('w0');
  });

  it('frontier counts distinct last var', () => {
    expect(frontierCypher(canonical()).cypher.endsWith('RETURN count(DISTINCT e1) AS frontier')).toBe(true);
  });

  it('canonical query answers 3 on the fixture', async () => {
    const engine = await openFixture();
    const { cypher, params } = compile(canonical(), { return: [{ v: 'e1', agg: 'count' }] });
    const res = await engine.query(cypher, params);
    expect(Object.values(res.rows[0] ?? {})).toEqual([3]);
  });

  it('default return without an answer is pinned', () => {
    expect(compile(canonical()).cypher.split(String.fromCharCode(10)).pop()).toBe('RETURN e1.node_id AS e1_node_id');
  });

  it('rejects bad aliases, collisions, ranges and empty returns', () => {
    const e1 = { v: 'e1' };
    expect(() => compile(canonical(), { return: [{ ...e1, agg: 'count' }, { ...e1, agg: 'count', distinct: true }] })).toThrow(/duplicate/);
    expect(() => compile(canonical(), { return: [{ ...e1, key: 'first name' }, { ...e1, key: 'first_name' }] })).toThrow(/duplicate/);
    expect(() => compile(canonical(), { return: [{ ...e1, agg: 'count', as: 'e1_node_id' }, { ...e1, key: 'node_id' }] })).toThrow(/duplicate/);
    expect(() => compile(canonical(), { return: [{ ...e1, as: 'a b' }] })).toThrow(/invalid alias/);
    expect(() => compile(canonical(), { return: [e1], orderBy: [{ item: 3 }] })).toThrow(/out of range/);
    expect(() => compile(canonical(), { return: [] })).toThrow();
  });

  it('rejects non-whitelisted op, agg, dir and bad variable names', () => {
    const bad = (mut: (p: Pattern) => void) => { const p = canonical(); mut(p); return () => compile(p); };
    expect(bad((p) => { p.anchor.filters[0]!.op = '= 1 OR 1=1 //' as never; })).toThrow(/operator/);
    expect(bad((p) => { p.hops[0]!.dir = 'sideways' as never; })).toThrow(/direction/);
    expect(bad((p) => { p.anchor.v = 'i0) DETACH DELETE (x'; })).toThrow(/variable/);
    expect(bad((p) => { p.hops[0]!.r = 'r1]-()'; })).toThrow(/variable/);
    expect(() => compile(canonical(), { return: [{ v: 'e1', agg: 'drop' as never }] })).toThrow(/aggregate/);
  });
});
