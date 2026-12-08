import { beforeAll, describe, expect, it } from 'vitest';
import { buildCatalog, checkGrounding, checkGroundingVerified, type Catalog, type Engine } from '@ferrata/core';
import { openFixture } from './fixture/open';

let engine: Engine;
let cat: Catalog;

beforeAll(async () => {
  engine = await openFixture({ readOnly: true });
  cat = await buildCatalog(engine);
});

const kinds = (cy: string) => checkGrounding(cy, cat).violations.map((v) => `${v.kind}:${v.token}`);

describe('checkGrounding', () => {
  it('clean canonical walk', () => {
    const cy = `MATCH (m:Intermediary)-[r1:intermediary_of]->(e:Entity)
WHERE m.node_id = $p0 AND e.jurisdiction = 'BVI' AND e.status = 'Shelf company'
RETURN count(DISTINCT e) AS n`;
    expect(checkGrounding(cy, cat)).toEqual({ ok: true, violations: [] });
  });

  it('invented label', () => {
    const r = checkGrounding('MATCH (c:Company) RETURN c', cat);
    expect(r.ok).toBe(false);
    expect(r.violations[0]).toMatchObject({ kind: 'label', token: 'Company' });
  });

  it('invented rel', () => {
    const r = checkGrounding('MATCH (e:Entity)-[:INCORPORATED_IN]->(a:Address) RETURN e', cat);
    expect(r.violations.map((v) => v.kind)).toEqual(['rel_type']);
  });

  it('wrong direction', () => {
    const r = checkGrounding('MATCH (e:Entity)-[:intermediary_of]->(i:Intermediary) RETURN e', cat);
    expect(r.violations.map((v) => v.kind)).toEqual(['direction']);
    expect(checkGrounding('MATCH (e:Entity)<-[:intermediary_of]-(i:Intermediary) RETURN e', cat).ok).toBe(true);
    expect(checkGrounding('MATCH (e:Entity)-[:intermediary_of]-(i:Intermediary) RETURN e', cat).ok).toBe(true);
  });

  it('invented key', () => {
    const r = checkGrounding('MATCH (e:Entity) WHERE e.country = $c RETURN e.name', cat);
    expect(r.violations).toHaveLength(1);
    expect(r.violations[0]).toMatchObject({ kind: 'prop_key', token: 'e.country' });
    expect(checkGrounding('MATCH (o:Officer) WHERE o.countries = $c RETURN o.name', cat).ok).toBe(true);
  });

  it('non-existent enum value', () => {
    const r = checkGrounding("MATCH (e:Entity) WHERE e.jurisdiction = 'British Virgin Islands' RETURN e", cat);
    expect(r.violations.map((v) => v.kind)).toEqual(['value']);
    expect(checkGrounding("MATCH (e:Entity) WHERE e.jurisdiction IN ['BVI', 'XYZ'] RETURN e", cat).violations).toHaveLength(1);
    expect(checkGrounding("MATCH (e:Entity {jurisdiction: 'BVI'}) RETURN e", cat).ok).toBe(true);
    expect(checkGrounding("MATCH (e:Entity {jurisdiction: 'Nowhere'}) RETURN e", cat).ok).toBe(false);
    expect(checkGrounding("MATCH (e:Entity) WHERE e.jurisdiction <> 'Nowhere' RETURN e", cat).ok).toBe(true);
    expect(checkGrounding("MATCH (e:Entity) WHERE e.jurisdiction = 'Nowhere' RETURN e", cat, { checkValues: false }).ok).toBe(true);
  });

  it('params are not values', () => {
    expect(checkGrounding('MATCH (e:Entity) WHERE e.jurisdiction = $j RETURN e', cat).ok).toBe(true);
    expect(checkGrounding('MATCH (e:Entity) WHERE e.jurisdiction IN $js RETURN e', cat).ok).toBe(true);
  });

  it('ignores comments and string contents', () => {
    const cy = `// MATCH (c:Company)
MATCH (e:Entity) /* -[:BOGUS]-> (x:Nope) */
WHERE e.name CONTAINS 'a (:Company) -[:X]-> e.country'
RETURN e.name`;
    expect(checkGrounding(cy, cat)).toEqual({ ok: true, violations: [] });
  });

  it('resolves unlabeled and rebound variables, skips unknown ones', () => {
    expect(kinds('MATCH (e:Entity) MATCH (e)-[:registered_address]->(a) RETURN a.address, e.bogus')).toEqual(['prop_key:e.bogus']);
    expect(kinds('MATCH (n) RETURN n.whatever')).toEqual([]);
    expect(kinds('MATCH (e:Entity) WITH e AS x RETURN x.whatever')).toEqual([]);
    expect(kinds('UNWIND $rows AS row RETURN row.country')).toEqual([]);
    expect(kinds('MATCH (n) WHERE n:Officer RETURN n.countries, n.country')).toEqual(['prop_key:n.country']);
  });

  it('rel properties and variable-length hops', () => {
    expect(checkGrounding("MATCH (:Officer)-[r:officer_of]->(e:Entity) WHERE r.link = 'director of' RETURN e", cat).ok).toBe(true);
    expect(kinds('MATCH (:Officer)-[r:officer_of]->(e:Entity) RETURN r.nope')).toEqual(['prop_key:r.nope']);
    expect(checkGrounding('MATCH (a:Entity)-[:similar|same_as*1..3]-(b:Entity) RETURN b', cat).ok).toBe(true);
    // variable-length: endpoint labels do not need to match a single hop
    expect(checkGrounding('MATCH (e:Entity)-[:intermediary_of*1..3]->(i:Intermediary) RETURN e', cat).ok).toBe(true);
  });

  it('valid gold-style multi-clause queries stay ok', () => {
    const q1 = `MATCH (i:Intermediary)-[:intermediary_of]->(e:Entity)
WHERE i.name CONTAINS 'MOSSACK' AND EXISTS { MATCH (e)<-[:officer_of]-(o:Officer) WHERE o.countries = $c }
WITH i, count(DISTINCT e) AS n
ORDER BY n DESC LIMIT 5
RETURN i.name AS name, n`;
    const q2 = `MATCH (o:Officer)-[r:officer_of]->(e:Entity)
WHERE r.link = 'shareholder of' AND e.status IN ['Active', 'Shelf company']
OPTIONAL MATCH (e)-[:registered_address]->(a:Address)
WITH o, e, a
CALL { WITH e MATCH (e)<-[:intermediary_of]-(m:Intermediary) RETURN count(m) AS ms }
UNWIND [1,2] AS k
RETURN o.name, e.name, a.address, ms ORDER BY e.name LIMIT 10`;
    const q3 = `MATCH p = (a:Entity)-[:similar]-(b:Entity) WHERE a.node_id < b.node_id RETURN count(p) AS c`;
    const q4 = `MATCH (e:Entity) WHERE COUNT { (e)<-[:officer_of]-() } > 1 AND e:Entity RETURN e.jurisdiction, e.incorporation_date`;
    for (const q of [q1, q2, q3, q4]) expect(checkGrounding(q, cat)).toEqual({ ok: true, violations: [] });
  });

  it('map projections are not label predicates', () => {
    expect(checkGrounding('MATCH (e:Entity) RETURN e { .name, c: e.countries }', cat).violations.map((v) => v.kind)).toEqual(['prop_key']);
    expect(checkGrounding('MATCH (e:Entity) RETURN e { .*, c: toLower(e.name) }', cat).ok).toBe(true);
    expect(checkGrounding('MATCH (e:Entity) RETURN e { .name, c: e.jurisdiction }', cat).ok).toBe(true);
  });

  it('reports syntax problems', () => {
    expect(checkGrounding("MATCH (e:Entity WHERE e.name = 'x RETURN e", cat).violations.some((v) => v.kind === 'syntax')).toBe(true);
    expect(checkGrounding('', cat).ok).toBe(false);
  });

  it('incomplete enum lists are not proof; the verified variant asks the store', async () => {
    const small = await buildCatalog(engine, { topK: 1 });
    const info = small.props.find((p) => p.owner === 'Entity' && p.key === 'jurisdiction')!;
    expect(info.top.length).toBeLessThan(info.distinct);
    const cy = "MATCH (e:Entity) WHERE e.jurisdiction = 'SAM' RETURN e";
    expect(checkGrounding("MATCH (e:Entity) WHERE e.jurisdiction = 'SAM' OR e.jurisdiction = 'Atlantis' RETURN e", small).ok).toBe(true);
    expect((await checkGroundingVerified(cy, small, engine)).ok).toBe(true);
    const bad = await checkGroundingVerified("MATCH (e:Entity) WHERE e.jurisdiction = 'Atlantis' RETURN e", small, engine);
    expect(bad.violations.map((v) => v.kind)).toEqual(['value']);
  });
});
