import { beforeAll, describe, expect, it } from 'vitest';
import { buildCatalog, checkGrounding, compile, Cursor, ensureLedgerSchema, executeQuery, fitMenu, fitMenuStage, recordWalk, VALUES_NOTE, splitFinalReturn, stagedFrontierCypher, type Catalog, type Engine, type Menu, type Pattern } from '@ferrata/core';
// Test-only: small synthetic stores, through the workspace alias (as fixture/open.ts does).
import { openNative } from '@ferrata/engine-native';
import { openFixture } from './fixture/open';

/**
 * Engine robustness from the small-tier eval (8c): queries that timed out or hit Relate's 256 MB value
 * limit on the full store, reproduced at fixture scale with a short statement timeout or a small
 * RELATE_EXPRESSION_MEMORY_LIMIT (read once per Database.open).
 */

/** An in-memory store whose single values are capped at `bytes` (Relate's expression memory limit). */
function openSmallValues(bytes: number): Engine {
  const before = process.env.RELATE_EXPRESSION_MEMORY_LIMIT;
  process.env.RELATE_EXPRESSION_MEMORY_LIMIT = String(bytes);
  try {
    return openNative(':memory:');
  } finally {
    if (before === undefined) delete process.env.RELATE_EXPRESSION_MEMORY_LIMIT;
    else process.env.RELATE_EXPRESSION_MEMORY_LIMIT = before;
  }
}

/** Counts every statement; `fail` makes matching statements throw what the engine would. */
function wrapped(inner: Engine, fail?: (cypher: string) => Error | undefined): Engine & { log: string[] } {
  const log: string[] = [];
  return {
    ...inner,
    log,
    query: (cypher, params) => {
      log.push(cypher);
      const err = fail?.(cypher);
      return err ? Promise.reject(err) : inner.query(cypher, params);
    },
    profile: inner.profile
      ? (cypher, params) => {
          log.push(cypher);
          const err = fail?.(cypher);
          return err ? Promise.reject(err) : inner.profile!(cypher, params);
        }
      : undefined,
  };
}

/** The errors Relate 1.5.0 raises, as the native client shapes them. */
function relateError(kind: 'timeout' | 'value'): Error {
  const e = new Error(
    kind === 'timeout'
      ? 'query timed out after 60s'
      : 'This statement tried to build a single value of 256 MB. This is a safety limit protecting against memory exhaustion',
  ) as Error & { code: string };
  e.code = kind === 'timeout' ? 'Neo.ClientError.Transaction.TransactionTimedOutClientConfiguration' : 'Neo.ClientError.General.TransactionOutOfMemoryError';
  return e;
}

describe('a multi-hop frontier through a hub is built hop by hop (8c: 30692, 30891, 30921, 31390)', { timeout: 30_000 }, () => {
  /**
   * 3,000 entities on one hub intermediary, 1,500 of them SAM: e0{SAM} <- hub -> e2 has 4.5M paths but
   * 3,000 frontier nodes. SOLO's only edge leads back to its own SAM entity (the same edge twice: not a
   * path); TWIN has two parallel edges to its SAM entity (two edges: a path back to it).
   */
  let e: Engine;
  let c: Catalog;
  beforeAll(async () => {
    e = openNative(':memory:', { timeoutMs: 3000 });
    await e.query("UNWIND range(1, 3000) AS i CREATE (:Entity {node_id: i, name: 'E' + toString(i), jurisdiction: CASE WHEN i <= 1500 THEN 'SAM' ELSE 'BVI' END})");
    await e.query("CREATE (:Entity {node_id: 4001, name: 'SOLO CO', jurisdiction: 'SAM'}), (:Entity {node_id: 4002, name: 'TWIN CO', jurisdiction: 'SAM'})");
    await e.query("CREATE (:Intermediary {node_id: 9001, name: 'HUB'}), (:Intermediary {node_id: 9002, name: 'SOLO'}), (:Intermediary {node_id: 9003, name: 'TWIN'})");
    await e.query('MATCH (i:Intermediary {node_id: 9001}), (x:Entity) WHERE x.node_id <= 3000 CREATE (i)-[:intermediary_of]->(x)');
    await e.query('MATCH (i:Intermediary {node_id: 9002}), (x:Entity {node_id: 4001}) CREATE (i)-[:intermediary_of]->(x)');
    await e.query('MATCH (i:Intermediary {node_id: 9003}), (x:Entity {node_id: 4002}) CREATE (i)-[:intermediary_of]->(x), (i)-[:intermediary_of]->(x)');
    c = await buildCatalog(e);
  });

  it('there and back through the hub: an exact frontier, no statement over the timeout', async () => {
    const log = wrapped(e);
    const cur = new Cursor(log, c);
    expect((await cur.start('Entity')).ok).toBe(true);
    expect((await cur.filter('jurisdiction', '=', 'SAM')).ok).toBe(true);
    const i1 = await cur.hop('intermediary_of', 'in', 'Intermediary');
    if (!i1.ok) throw new Error(i1.refusal.message);
    expect(i1.menu.at.size).toBe(3);
    const e2 = await cur.hop('intermediary_of', 'out', 'Entity');
    if (!e2.ok) throw new Error(e2.refusal.message);
    // The hub's 3,000 entities and TWIN CO (its second edge); never SOLO CO (only its own edge back).
    expect(e2.menu.at).toEqual({ v: 'e2', label: 'Entity', size: 3001 });
    const look = await cur.look();
    if (!look.ok) throw new Error(look.refusal.message);
    expect(look.menu.at.size).toBe(3001);
    // Every frontier statement starts the second hop from distinct intermediaries.
    for (const q of log.log.filter((x) => x.includes('(i1)-[r2:intermediary_of]->(e2:Entity)'))) {
      expect(q).toMatch(/WITH i1, min\(id\(r1\)\) AS lo_r1, max\(id\(r1\)\) AS hi_r1\nMATCH \(i1\)-\[r2:intermediary_of\]->\(e2:Entity\)\nWHERE NOT \(lo_r1 = hi_r1 AND id\(r2\) = lo_r1\)/);
    }
    // Grounding on the staged frontier: a real value of the label, absent here, is refused; a present one is accepted.
    const bvi = await cur.filter('jurisdiction', '=', 'BVI');
    if (!bvi.ok) throw new Error(bvi.refusal.message);
    expect(bvi.menu.at.size).toBe(1500);
  });

  it('the answer itself keeps the single MATCH (row multiplicity is the query the agent asked for)', async () => {
    const cur = new Cursor(e, c);
    await cur.start('Entity');
    await cur.filter('name', '=', 'TWIN CO');
    await cur.hop('intermediary_of', 'in', 'Intermediary');
    await cur.hop('intermediary_of', 'out', 'Entity');
    const a = await cur.answer({ return: [{ v: 'e2', key: 'name' }] });
    if (!a.ok) throw new Error(a.refusal.message);
    expect(a.result.cypher).toBe(
      'MATCH (e0:Entity)<-[r1:intermediary_of]-(i1:Intermediary)-[r2:intermediary_of]->(e2:Entity)\nWHERE e0.name = $p0\nRETURN e2.name AS e2_name',
    );
    expect(a.result.rows).toEqual([{ e2_name: 'TWIN CO' }, { e2_name: 'TWIN CO' }]);
  });

  it('a set-valued answer on that walk is read hop by hop; a path-counting one is refused, never thrown (8c: 31390)', async () => {
    const cur = new Cursor(e, c);
    await cur.start('Entity');
    await cur.filter('jurisdiction', '=', 'SAM');
    await cur.hop('intermediary_of', 'in', 'Intermediary');
    await cur.hop('intermediary_of', 'out', 'Entity');
    const a = await cur.answer({ return: [{ v: 'e2', key: 'name' }], distinct: true });
    if (!a.ok) throw new Error(a.refusal.message);
    expect(a.result.rows).toHaveLength(3001);
    expect(a.result.rows).not.toContainEqual({ e2_name: 'SOLO CO' });
    expect(a.result.cypher).toBe(
      'MATCH (e0:Entity)<-[r1:intermediary_of]-(i1:Intermediary)\nWHERE e0.jurisdiction = $p0\n' +
        'WITH i1, min(id(r1)) AS lo_r1, max(id(r1)) AS hi_r1\nMATCH (i1)-[r2:intermediary_of]->(e2:Entity)\n' +
        'WHERE NOT (lo_r1 = hi_r1 AND id(r2) = lo_r1)\nRETURN DISTINCT e2.name AS e2_name',
    );
    expect(checkGrounding(a.result.cypher, c).ok).toBe(true);
    const n = await cur.answer({ return: [{ v: 'e2', agg: 'count', distinct: true }] });
    expect(n.ok && n.result.rows).toEqual([{ count_e2: 3001 }]);
    // One row per path (4.5M of them): the agent's own query, compiled as asked; the timeout is a refusal.
    const paths = await cur.answer({ return: [{ v: 'e2', key: 'name' }] });
    if (paths.ok) throw new Error('expected a refusal');
    expect(paths.refusal.code).toBe('too_costly');
    expect(cur.state().steps.at(-1)).toMatchObject({ op: 'answer', ok: false, refusal: 'too_costly' });
  });

  it('where an edge could be walked twice, an exploding frontier keeps the first paths as a lower bound', async () => {
    // e0 -> a1 <- e2 -> a3 over two addresses each shared by the same 400 entities: 320,000 paths, two
    // frontier nodes (r3 must differ from r2, so a3 is the other address).
    const s = openNative(':memory:', { timeoutMs: 3000 });
    await s.query("CREATE (:Address {node_id: 9001, address: 'ONE HUB STREET'}), (:Address {node_id: 9002, address: 'TWO HUB STREET'})");
    await s.query("UNWIND range(1, 400) AS i CREATE (:Entity {node_id: i, name: 'E' + toString(i)})");
    await s.query('MATCH (a:Address), (x:Entity) CREATE (x)-[:registered_address]->(a)');
    const cur = new Cursor(s, await buildCatalog(s));
    await cur.start('Entity');
    await cur.hop('registered_address', 'out', 'Address');
    expect((await cur.hop('registered_address', 'in', 'Entity')).ok).toBe(true);
    const r = await cur.hop('registered_address', 'out', 'Address');
    if (!r.ok) throw new Error(r.refusal.message);
    expect(r.menu.at).toEqual({ v: 'a3', label: 'Address', size: 2, sizeCapped: true });
  });

  it('on a hop-by-hop frontier a value the label lacks is refused before the candidate menu is built (8e round 1)', async () => {
    const log = wrapped(e);
    const cur = new Cursor(log, c);
    await cur.start('Entity');
    await cur.filter('jurisdiction', '=', 'SAM');
    await cur.hop('intermediary_of', 'in', 'Intermediary');
    expect((await cur.hop('intermediary_of', 'out', 'Entity')).ok).toBe(true);
    log.log.length = 0;
    const r = await cur.filter('name', '=', 'NO SUCH COMPANY');
    if (r.ok) throw new Error('expected a refusal');
    expect(r.refusal.code).toBe('unknown_value');
    expect(log.log).toContain('MATCH (x:Entity)\nWHERE x.name IN $fvals\nRETURN DISTINCT x.name AS v\nLIMIT 1');
    // No candidate menu: no statement filters the hop's entities by the invented name.
    expect(log.log.some((q) => q.includes('e2.name = $'))).toBe(false);
    // A real value still goes through the candidate menu and is accepted.
    expect((await cur.filter('name', '=', 'E2')).ok).toBe(true);
  });

  it('a stage the engine cannot hold falls back to the single MATCH, as before (8c: 31405 third hop)', async () => {
    // 300 SAM entities on one hub with 300 entities: 90,000 paths, 300 frontier nodes. Every hop-by-hop
    // statement is refused as if its grouping were over the value limit.
    const s = openNative(':memory:');
    await s.query("CREATE (:Intermediary {node_id: 9001, name: 'HUB'})");
    await s.query("UNWIND range(1, 300) AS i CREATE (:Entity {node_id: i, name: 'E' + toString(i), jurisdiction: 'SAM'})");
    await s.query('MATCH (i:Intermediary), (x:Entity) CREATE (i)-[:intermediary_of]->(x)');
    const log = wrapped(s, (q) => (q.includes('min(id(') ? relateError('value') : undefined));
    const cur = new Cursor(log, await buildCatalog(s));
    await cur.start('Entity');
    await cur.filter('jurisdiction', '=', 'SAM');
    await cur.hop('intermediary_of', 'in', 'Intermediary');
    const r = await cur.hop('intermediary_of', 'out', 'Entity');
    if (!r.ok) throw new Error(r.refusal.message);
    expect(r.menu.at).toEqual({ v: 'e2', label: 'Entity', size: 300 });
    expect(log.log.some((q) => q.includes('min(id('))).toBe(true);
    const a = await cur.answer({ return: [{ v: 'e2', key: 'name' }], distinct: true });
    if (!a.ok) throw new Error(a.refusal.message);
    expect(a.result.rows).toHaveLength(300);
    expect(a.result.cypher).not.toContain('min(id(');
  });

  it('a walk where two hops further apart could reuse one edge keeps the single MATCH', () => {
    const t = (v: string, label: string) => ({ v, label, filters: [] });
    const p: Pattern = {
      anchor: t('e0', 'Entity'),
      hops: [
        { r: 'r1', type: 'registered_address', dir: 'out', relFilters: [], target: t('a1', 'Address') },
        { r: 'r2', type: 'registered_address', dir: 'in', relFilters: [], target: t('e2', 'Entity') },
        { r: 'r3', type: 'registered_address', dir: 'out', relFilters: [], target: t('a3', 'Address') },
      ],
    };
    expect(stagedFrontierCypher(p).cypher).toBe(
      'MATCH (e0:Entity)-[r1:registered_address]->(a1:Address)<-[r2:registered_address]-(e2:Entity)-[r3:registered_address]->(a3:Address)\n' +
        'RETURN count(DISTINCT a3) AS frontier',
    );
    p.hops[2]!.type = 'officer_of';
    expect(stagedFrontierCypher(p).cypher).toContain('WITH DISTINCT e2\nMATCH (e2)-[r3:officer_of]->(a3:Address)\nWHERE true');
  });
});

describe('answers over the engine value limit are read in pages (8c: 21321, 21336)', { timeout: 30_000 }, () => {
  /** 1,200 entities with a ~400-byte note: a whole-node answer is ~0.5 MB, over a 200 KB value limit; names stay short. */
  let small: Engine;
  let normal: Engine;
  let c: Catalog;
  const fill = (e: Engine) =>
    e.query(
      "UNWIND range(1, 1200) AS i CREATE (:Entity {node_id: i, name: 'ENTITY ' + toString(i), note: reduce(s = '', k IN range(1, 40) | s + 'note......'), " +
        "jurisdiction: CASE WHEN i % 3 = 0 THEN 'SAM' ELSE 'BVI' END})",
    );
  const idOf = (r: Record<string, unknown>) => Number((r.e0 as { properties: { node_id: unknown } }).properties.node_id);
  beforeAll(async () => {
    small = openSmallValues(200_000);
    normal = openNative(':memory:');
    await fill(small);
    await fill(normal);
    c = await buildCatalog(normal);
  });

  it('the store really refuses the whole result in one value', async () => {
    await expect(small.query('MATCH (e0:Entity) RETURN e0')).rejects.toThrow(/single value/);
  });

  it('a whole-node answer is read in node id order, complete, and marked as paged (8c fix round 1: keyset)', async () => {
    const log = wrapped(small);
    // A 100-node menu sample keeps the menu's own sort (whole sample nodes) under this tiny limit.
    const cur = new Cursor(log, c, { sampleAbove: 100 });
    expect((await cur.start('Entity')).ok).toBe(true);
    expect((await cur.filter('jurisdiction', '=', 'BVI')).ok).toBe(true);
    const a = await cur.answer({ return: [{ v: 'e0' }] });
    if (!a.ok) throw new Error(a.refusal.message);
    // The cypher is the one-statement query whose rows these are; the page statement is in `paged`.
    expect(a.result.cypher).toBe('MATCH (e0:Entity)\nWHERE e0.jurisdiction = $p0\nRETURN e0 AS e0');
    const statement = 'MATCH (e0:Entity)\nWHERE e0.jurisdiction = $p0 AND id(e0) > $__after\nWITH e0\nORDER BY id(e0)\nLIMIT $__limit\nRETURN e0 AS e0';
    expect(a.result.paged).toEqual({ pages: expect.any(Number), pageRows: expect.any(Number), order: 'id', statement });
    expect(a.result.paged!.pages).toBeGreaterThan(2);
    expect(a.result.rows).toHaveLength(800);
    const ref = (await normal.query(a.result.cypher, a.result.params)).rows;
    expect(a.result.rows.map(idOf).sort((x, y) => x - y)).toEqual(ref.map(idOf).sort((x, y) => x - y));
    // Node id order, page after page: each page continues after the last id.
    const ids = a.result.rows.map((r) => (r.e0 as { id: number }).id);
    expect(ids).toEqual([...ids].sort((x, y) => x - y));
    expect(log.log).toContain('MATCH (e0:Entity)\nWHERE e0.jurisdiction = $p0\nRETURN count(e0) AS n');
    // The page bounds are parameters, never spliced into the text.
    expect(log.log.filter((q) => q === statement).length).toBeGreaterThan(2);
  });

  it('a limit survives the paging', async () => {
    const cur = new Cursor(small, c);
    await cur.start('Entity');
    const lim = await cur.answer({ return: [{ v: 'e0' }], limit: 1000 });
    if (!lim.ok) throw new Error(lim.refusal.message);
    expect(lim.result.rows).toHaveLength(1000);
    expect(new Set(lim.result.rows.map(idOf)).size).toBe(1000);
    expect(lim.result.cypher).toBe('MATCH (e0:Entity)\nRETURN e0 AS e0\nLIMIT 1000');
  });

  it('any other answer over the limit pages in engine order with SKIP/LIMIT parameters', async () => {
    const log = wrapped(small);
    const cur = new Cursor(log, c);
    await cur.start('Entity');
    const a = await cur.answer({ return: [{ v: 'e0' }, { v: 'e0', key: 'jurisdiction' }] });
    if (!a.ok) throw new Error(a.refusal.message);
    const statement = 'MATCH (e0:Entity)\nRETURN e0 AS e0, e0.jurisdiction AS e0_jurisdiction\nSKIP $__skip\nLIMIT $__limit';
    expect(a.result.paged).toMatchObject({ order: 'engine', statement });
    expect(a.result.cypher).toBe('MATCH (e0:Entity)\nRETURN e0 AS e0, e0.jurisdiction AS e0_jurisdiction');
    expect(new Set(a.result.rows.map(idOf)).size).toBe(1200);
    expect(log.log).toContain('MATCH (e0:Entity)\nRETURN count(*) AS __n');
  });

  it('more rows than an answer can page through is refused, never thrown', async () => {
    const cur = new Cursor(small, c, { answerRows: 500 });
    await cur.start('Entity');
    const a = await cur.answer({ return: [{ v: 'e0' }] });
    if (a.ok) throw new Error('expected a refusal');
    expect(a.refusal.code).toBe('too_costly');
    expect(a.refusal.message).toContain('it has 1,200 rows, more than the 500 read in pages');
  });

  it('the shared executor pages a hand-written query the same way (T1/T2 candidates, 8c fix round 1)', async () => {
    const r = await executeQuery(small, "MATCH (e:Entity) WHERE e.jurisdiction = 'BVI' RETURN e;", {});
    if (!r.ok) throw new Error(r.reason);
    expect(r.rows).toHaveLength(800);
    expect(r.columns).toEqual(['e']);
    expect(r.cypher).toBe("MATCH (e:Entity) WHERE e.jurisdiction = 'BVI' RETURN e;");
    expect(r.paged).toMatchObject({ order: 'engine', statement: "MATCH (e:Entity) WHERE e.jurisdiction = 'BVI'\nRETURN e\nSKIP $__skip\nLIMIT $__limit" });
    const capped = await executeQuery(small, 'MATCH (e:Entity) RETURN e', {}, { maxRows: 1000 });
    expect(capped).toEqual({ ok: false, reason: 'the result has 1,200 rows, more than the 1,000 read in pages' });
  });

  it('paging stops at its time limit with a refusal (8c fix round 1)', async () => {
    const slow: Engine = {
      ...small,
      profile: undefined,
      query: async (q, p) => {
        if (q.includes('$__after')) await new Promise((r) => setTimeout(r, 80));
        return small.query(q, p);
      },
    };
    const cur = new Cursor(slow, c, { answerPagingMs: 50 });
    await cur.start('Entity');
    const a = await cur.answer({ return: [{ v: 'e0' }] });
    if (a.ok) throw new Error('expected a refusal');
    expect(a.refusal.code).toBe('too_costly');
    expect(a.refusal.message).toMatch(/reading the result in pages ran past 0 s \(\d+ rows read\)/);
  });

  it('pages that do not add up to the counted rows are refused, never thrown (8c fix round 1)', async () => {
    let dropped = false;
    const lossy: Engine = {
      ...small,
      profile: undefined,
      query: async (q, p) => {
        const r = await small.query(q, p);
        if (!q.includes('$__after') || dropped) return r;
        dropped = true;
        return { ...r, rows: r.rows.slice(1) };
      },
    };
    const cur = new Cursor(lossy, c);
    await cur.start('Entity');
    const a = await cur.answer({ return: [{ v: 'e0' }] });
    if (a.ok) throw new Error('expected a refusal');
    expect(a.refusal.code).toBe('too_costly');
    expect(a.refusal.message).toMatch(/the pages returned [0-9,]+ rows where the walk counts 1,200/);
  });
});

describe('an ordered answer over the value limit sorts in a WITH (8c: 44585)', { timeout: 30_000 }, () => {
  /**
   * 60,000 officers on 2,000 entities, 29,003 distinct names; the three HUB names hold ~667 entities each.
   * Under a 24 MB value limit Relate refuses `RETURN name, count ORDER BY ... LIMIT 3` (the RETURN builds every
   * group into one value before the limit) but runs the same projection, sort and limit in a WITH.
   */
  let e: Engine;
  let c: Catalog;
  beforeAll(async () => {
    e = openSmallValues(24_000_000);
    await e.query(
      "UNWIND range(1, 2000) AS j CREATE (x:Entity {node_id: j, name: 'E' + toString(j)}) WITH x, j UNWIND range(0, 29) AS k " +
        "CREATE (:Officer {node_id: 100000 + j * 100 + k, name: CASE WHEN k = 0 THEN 'HUB ' + toString(j % 3) ELSE 'OFFICER ' + toString((j * 29 + k) % 29000) END})-[:officer_of]->(x)",
    );
    c = await buildCatalog(e);
  });

  it('the top officers by entity count come back, from the WITH form', async () => {
    const log = wrapped(e);
    // A 100-node sample keeps the hop menu on catalog hops (its exact hop pass would not fit 24 MB either).
    const cur = new Cursor(log, c, { sampleAbove: 100 });
    expect((await cur.start('Officer')).ok).toBe(true);
    expect((await cur.hop('officer_of', 'out', 'Entity')).ok).toBe(true);
    const spec = { return: [{ v: 'o0', key: 'name' }, { v: 'e1', agg: 'count' as const }], orderBy: [{ item: 1, desc: true }], limit: 3 };
    const a = await cur.answer(spec);
    if (!a.ok) throw new Error(a.refusal.message);
    expect(a.result.rows.map((r) => r.count_e1)).toEqual([667, 667, 666]);
    expect(new Set(a.result.rows.map((r) => r.o0_name))).toEqual(new Set(['HUB 0', 'HUB 1', 'HUB 2']));
    // The RETURN form was refused by the engine; the rows came from (and the reported cypher is) the WITH form.
    expect(a.result.columns).toEqual(['o0_name', 'count_e1']);
    expect(a.result.cypher).toBe(
      'MATCH (o0:Officer)-[r1:officer_of]->(e1:Entity)\nWITH o0.name AS o0_name, count(e1) AS count_e1\nORDER BY count_e1 DESC\nLIMIT 3\nRETURN o0_name, count_e1',
    );
    expect(log.log).toContain('MATCH (o0:Officer)-[r1:officer_of]->(e1:Entity)\nRETURN o0.name AS o0_name, count(e1) AS count_e1\nORDER BY count_e1 DESC\nLIMIT 3');
    expect(checkGrounding(a.result.cypher, c).ok).toBe(true);
  });
  it('the shared executor sorts a hand-written ordered aggregate in a WITH, keeping its column names', async () => {
    const q = 'MATCH (o:Officer)-[:officer_of]->(x:Entity)\nRETURN o.name, count(x) ORDER BY count(x) DESC LIMIT 3';
    await expect(e.query(q)).rejects.toThrow(/single value/);
    const r = await executeQuery(e, q);
    if (!r.ok) throw new Error(r.reason);
    expect(r.columns).toEqual(['o.name', 'count(x)']);
    expect(r.rows.map((x) => x['count(x)'])).toEqual([667, 667, 666]);
    expect(r.cypher).toBe('MATCH (o:Officer)-[:officer_of]->(x:Entity)\nWITH o.name AS `o.name`, count(x) AS `count(x)`\nORDER BY `count(x)` DESC\nLIMIT 3\nRETURN `o.name`, `count(x)`');
    expect(r.paged!.statement).toContain('SKIP $__skip\nLIMIT $__limit\nRETURN `o.name`, `count(x)`');
  });
});

describe('splitFinalReturn reads only the final RETURN of a query', () => {
  it('ignores strings, comments and brackets; keeps DISTINCT, aliases, ORDER BY, SKIP and LIMIT', () => {
    const q = "MATCH (n:Entity) WHERE n.name = 'x RETURN y' // RETURN z\nCALL { WITH n RETURN n AS m }\nRETURN DISTINCT n.name AS name, count(*), [x IN n.tags | x] ORDER BY count(*) DESC, name SKIP $s LIMIT 10;";
    expect(splitFinalReturn(q)).toEqual({
      head: "MATCH (n:Entity) WHERE n.name = 'x RETURN y' // RETURN z\nCALL { WITH n RETURN n AS m }",
      distinct: true,
      items: [{ expr: 'n.name', alias: 'name' }, { expr: 'count(*)' }, { expr: '[x IN n.tags | x]' }],
      orderBy: 'count(*) DESC, name',
      skip: '$s',
      limit: '10',
    });
  });

  it('leaves other shapes alone', () => {
    expect(splitFinalReturn('MATCH (n) RETURN n UNION MATCH (m) RETURN m')).toBeNull();
    expect(splitFinalReturn('MATCH (n) RETURN n LIMIT 3 SKIP 1')).toBeNull();
    expect(splitFinalReturn('CREATE (n:X)')).toBeNull();
  });
});

describe('a statement the engine stops is a refusal, and the walk stays put (8c safety net)', () => {
  let fixture: Engine;
  let cat: Catalog;
  beforeAll(async () => {
    fixture = await openFixture({ readOnly: true });
    cat = await buildCatalog(fixture);
  });

  it('a timed-out hop is refused as too_costly; the frontier and the walk are unchanged', async () => {
    let failing = false;
    const e = wrapped(fixture, (q) => (failing && q.includes('officer_of') ? relateError('timeout') : undefined));
    const cur = new Cursor(e, cat);
    expect((await cur.start('Entity')).ok).toBe(true);
    expect((await cur.filter('jurisdiction', '=', 'BVI')).ok).toBe(true);
    const before = cur.state();
    failing = true;
    const r = await cur.hop('officer_of', 'in', 'Officer');
    if (r.ok) throw new Error('expected a refusal');
    expect(r.refusal.code).toBe('too_costly');
    expect(r.refusal.message).toContain("hop could not finish: its query ran past the engine's statement time limit");
    const after = cur.state();
    expect(after.pattern).toEqual(before.pattern);
    expect(after.frontier).toBe(before.frontier);
    expect(after.steps.at(-1)).toMatchObject({ op: 'hop', ok: false, refusal: 'too_costly' });
    // The step keeps the engine's code and message and the statement it stopped (8c fix round 1).
    expect(after.steps.at(-1)!.engineError).toEqual({
      code: 'Neo.ClientError.Transaction.TransactionTimedOutClientConfiguration',
      message: 'query timed out after 60s',
      statement: expect.stringContaining('[r1:officer_of]'),
    });
    failing = false;
    expect((await cur.hop('officer_of', 'in', 'Officer')).ok).toBe(true);
  });

  it('an answer over the value limit that paging cannot help, or that times out, is refused', async () => {
    let kind: 'timeout' | 'value' = 'timeout';
    const e = wrapped(fixture, (q) => (q.includes('RETURN e0 AS e0') || q.includes('RETURN count(e0) AS n') ? relateError(kind) : undefined));
    const cur = new Cursor(e, cat);
    expect((await cur.start('Entity')).ok).toBe(true);
    const t = await cur.answer({ return: [{ v: 'e0' }] });
    expect(!t.ok && t.refusal.code).toBe('too_costly');
    expect(!t.ok && t.refusal.message).toContain('answer could not finish');
    kind = 'value';
    const v = await cur.answer({ return: [{ v: 'e0' }] });
    expect(!v.ok && v.refusal.code).toBe('too_costly');
    expect(!v.ok && v.refusal.message).toContain("memory limit (256 MB)");
  });

  it("the ledger keeps a too_costly step's engine error and a paged answer's pages (8c fix round 1)", async () => {
    const w = await openFixture();
    const e = wrapped(w, (q) => (q.includes('officer_of') ? relateError('value') : undefined));
    const cur = new Cursor(e, await buildCatalog(w));
    await cur.start('Entity');
    expect((await cur.hop('officer_of', 'in', 'Officer')).ok).toBe(false);
    const s = cur.state();
    const paged = { pages: 3, pageRows: 50000, order: 'id' as const, statement: 'MATCH (e0:Entity)\nWHERE id(e0) > $__after\nWITH e0\nORDER BY id(e0)\nLIMIT $__limit\nRETURN e0 AS e0' };
    await ensureLedgerSchema(w);
    await recordWalk(w, { goal: 'ledger', method: 'ferrata', steps: s.steps, pattern: s.pattern, outcome: 'answered', cypher: 'MATCH (e0:Entity)\nRETURN e0 AS e0', paged, ms: 1 });
    const rows = (await w.query("MATCH (x:Walk {goal: 'ledger'})-[:STEP]->(st:Step {op: 'hop'}) RETURN x.paged AS paged, st.engineError AS err")).rows;
    expect(JSON.parse(String(rows[0]!.paged))).toEqual(paged);
    expect(JSON.parse(String(rows[0]!.err))).toMatchObject({ code: 'Neo.ClientError.General.TransactionOutOfMemoryError', statement: expect.stringContaining('officer_of') });
  });

  it('other engine failures still propagate', async () => {
    const e = wrapped(fixture, (q) => (q.includes('officer_of') ? new Error('disk on fire') : undefined));
    const cur = new Cursor(e, cat);
    expect((await cur.start('Entity')).ok).toBe(true);
    await expect(cur.hop('officer_of', 'in', 'Officer')).rejects.toThrow('disk on fire');
  });
});

describe('every key of the label is in the menu, a low-fill one too (8e)', () => {
  /**
   * 300 entities with 14 well-filled keys (k01..k14, each with 3 values) and `jurisdiction`; `status` is on 30 of
   * them only (fill 0.1): the 12-key cut used to hide it, so a walk could not know it existed.
   */
  let e: Engine;
  let c: Catalog;
  beforeAll(async () => {
    e = openNative(':memory:');
    const ks = Array.from({ length: 14 }, (_, k) => `k${String(k + 1).padStart(2, '0')}: 'v' + toString((i + ${0}) % 3)`).join(', ');
    await e.query(`UNWIND range(1, 300) AS i CREATE (:Entity {node_id: i, name: 'E' + toString(i), jurisdiction: CASE WHEN i % 2 = 0 THEN 'BVI' ELSE 'PMA' END, ${ks}})`);
    await e.query("MATCH (x:Entity) WHERE x.node_id % 10 = 0 SET x.status = CASE WHEN x.node_id % 20 = 0 THEN 'Shelf company' ELSE 'Active' END");
    c = await buildCatalog(e);
  });

  it('start, filter and look all list status with its values; a filter on them is accepted', async () => {
    const cur = new Cursor(e, c);
    const start = await cur.start('Entity');
    if (!start.ok) throw new Error(start.refusal.message);
    const keys = c.props.filter((p) => p.ownerKind === 'node' && p.owner === 'Entity' && p.key !== 'node_id').map((p) => p.key);
    expect(keys.length).toBeGreaterThan(12);
    expect(start.menu.props.map((p) => p.key).sort()).toEqual([...keys].sort());
    expect(start.menu.props.find((p) => p.key === 'status')).toMatchObject({ fill: 0.1, kind: 'enum' });
    const bvi = await cur.filter('jurisdiction', '=', 'BVI');
    if (!bvi.ok) throw new Error(bvi.refusal.message);
    const status = bvi.menu.props.find((p) => p.key === 'status');
    expect(status).toMatchObject({ key: 'status', fill: 0.2, kind: 'enum' });
    expect(status!.top).toEqual([{ value: 'Active', count: 15 }, { value: 'Shelf company', count: 15 }]);
    expect(bvi.menu.props.map((p) => p.key).sort()).toEqual([...keys].sort());
    expect(JSON.stringify(bvi.menu).length).toBeLessThanOrEqual(6000);
    const look = await cur.look();
    if (!look.ok) throw new Error(look.refusal.message);
    expect(look.menu.props.find((p) => p.key === 'status')?.top?.map((t) => t.value)).toContain('Shelf company');
    const shelf = await cur.filter('status', '=', 'Shelf company');
    if (!shelf.ok) throw new Error(shelf.refusal.message);
    expect(shelf.menu.at.size).toBe(15);
  });

  it('a menu over its budget drops values before keys, and says how to get them', () => {
    const props = Array.from({ length: 40 }, (_, i) => ({
      key: `key_${i}`, fill: 1 - i / 100, kind: 'enum' as const,
      top: Array.from({ length: 8 }, (_, j) => ({ value: `a fairly long enum value number ${j} for key ${i}`, count: 100 - j })),
    }));
    const m = fitMenu({ at: { v: 'e0', label: 'Entity', size: 10 }, hops: [], props, samples: [], cypher: 'MATCH (e0:Entity)\nRETURN e0.node_id AS e0_node_id' }, 3000);
    expect(JSON.stringify(m).length).toBeLessThanOrEqual(3000);
    expect(m.props.map((p) => p.key)).toEqual(props.map((p) => p.key));
    expect(m.props[0]!.top?.length).toBeGreaterThan(0);
    expect(m.props.at(-1)!.top).toBeUndefined();
    expect(m.values).toBe(VALUES_NOTE);
  });
});

describe('menus: fill, absent keys and the values note (8e round 1)', () => {
  /** 300 entities: `rare` on 1, `former_name` '' on all but 3, `gone` only on PMA ones, `code` text everywhere. */
  let e: Engine;
  let c: Catalog;
  beforeAll(async () => {
    e = openNative(':memory:');
    await e.query(
      "UNWIND range(1, 300) AS i CREATE (:Entity {node_id: i, name: 'E' + toString(i), jurisdiction: CASE WHEN i % 2 = 0 THEN 'BVI' ELSE 'PMA' END, " +
        "former_name: CASE WHEN i <= 6 AND i % 2 = 0 THEN 'OLD ' + toString(i) ELSE '' END, code: 'C' + toString(i)})",
    );
    await e.query("MATCH (x:Entity {node_id: 2}) SET x.rare = 'yes'");
    await e.query("MATCH (x:Entity) WHERE x.node_id % 2 = 1 SET x.gone = 'here'");
    c = await buildCatalog(e, { enumMaxDistinct: 2 });
  });

  it('a key on one node shows fill 0.01, never 0; an empty string is no value', async () => {
    const cur = new Cursor(e, c);
    const start = await cur.start('Entity');
    if (!start.ok) throw new Error(start.refusal.message);
    expect(start.menu.props.find((p) => p.key === 'rare')?.fill).toBe(0.01);
    const bvi = await cur.filter('jurisdiction', '=', 'BVI');
    if (!bvi.ok) throw new Error(bvi.refusal.message);
    expect(bvi.menu.props.find((p) => p.key === 'rare')?.fill).toBe(0.01); // 1 of 150
    expect(bvi.menu.props.find((p) => p.key === 'former_name')?.fill).toBe(0.02); // 3 of 150 hold a non-empty one
    // '' is still a value a filter can use.
    expect((await cur.filter('former_name', '=', '')).ok).toBe(true);
  });

  it('keys no node holds are one compact `absent` list (`notInSample` when sampled), and no key says approx', async () => {
    const cur = new Cursor(e, c);
    await cur.start('Entity');
    const bvi = await cur.filter('jurisdiction', '=', 'BVI');
    if (!bvi.ok) throw new Error(bvi.refusal.message);
    expect(bvi.menu.sampled).toBeUndefined();
    expect(bvi.menu.absent).toEqual(['gone']);
    expect(bvi.menu.props.some((p) => p.key === 'gone')).toBe(false);
    const small = new Cursor(e, c, { sampleAbove: 50 });
    await small.start('Entity');
    const s = await small.filter('jurisdiction', '=', 'BVI');
    if (!s.ok) throw new Error(s.refusal.message);
    expect(s.menu.sampled).toEqual({ of: 150, used: 50 });
    // Only the sample was read: the other nodes may hold it, so it is not called absent.
    expect(s.menu.absent).toBeUndefined();
    expect(s.menu.notInSample).toContain('gone');
    expect(s.menu.props.some((p) => p.key === 'gone')).toBe(false);
    expect(s.menu.props.every((p) => p.approx === undefined)).toBe(true);
  });

  it('a key with one value on the frontier ranks after the keys that split it', async () => {
    const cur = new Cursor(e, c);
    await cur.start('Entity');
    const bvi = await cur.filter('jurisdiction', '=', 'BVI');
    if (!bvi.ok) throw new Error(bvi.refusal.message);
    // jurisdiction is all BVI here: filtering on it again changes nothing.
    expect(bvi.menu.props.map((p) => p.key)).toEqual(['code', 'name', 'jurisdiction', 'former_name', 'rare']);
  });

  it('values a coarse trim stage left room for come back, best keys first', () => {
    const top = Array.from({ length: 3 }, (_, j) => ({ value: `v${j}`, count: 9 - j }));
    const props = Array.from({ length: 16 }, (_, i) => ({ key: `k${String(i).padStart(2, '0')}`, fill: 1, kind: 'enum' as const, top: structuredClone(top) }));
    const link = { key: 'link', top: Array.from({ length: 5 }, (_, j) => ({ value: `a long relationship value number ${j}`, count: 5 - j })) };
    const hops = Array.from({ length: 6 }, (_, i) => ({ type: `T${i}`, dir: 'out' as const, label: 'X', nodes: 1, edges: 1, relProps: [structuredClone(link)] }));
    const full: Menu = { at: { v: 'n', label: 'X', size: 10 }, hops, props, samples: [], cypher: 'MATCH (n:X)' };
    const bare = structuredClone(full);
    for (const h of bare.hops) h.relProps = [];
    // Only dropping every relationship value (stage 6) fits; the keys past MAX_PROPS lost theirs at stage 1.
    // (+100: room for the values note while some key still lacks values.)
    const { menu, stage } = fitMenuStage(full, JSON.stringify(bare).length + 100);
    expect(stage).toBe(6);
    expect(menu.hops.every((h) => h.relProps.length === 0)).toBe(true);
    expect(menu.props.map((p) => p.top?.length)).toEqual(props.map(() => 3));
    expect(menu.values).toBeUndefined();
    // With less room, the best-ranked of them get theirs back first.
    const tight = fitMenuStage(full, JSON.stringify(bare).length - 100).menu;
    expect(tight.props.map((p) => p.top?.length ?? 0)).toEqual([...props.slice(0, 13).map(() => 3), 0, 0, 0]);
    expect(tight.values).toBeDefined();
  });

  it('a filter on an absent key is refused at once, naming the keys the frontier holds; IS NULL still passes', async () => {
    const log = wrapped(e);
    const cur = new Cursor(log, c);
    await cur.start('Entity');
    await cur.filter('jurisdiction', '=', 'BVI');
    log.log.length = 0;
    const r = await cur.filter('gone', '=', 'here');
    if (r.ok) throw new Error('expected a refusal');
    expect(r.refusal.code).toBe('empty_frontier');
    expect(r.refusal.message).toMatch(/^no node here has gone: it is a key of Entity, but none of the 150 Entity nodes here holds a value for it/);
    expect(r.refusal.message).toContain('Keys here: ');
    expect(r.refusal.suggestions).toContainEqual({ key: 'jurisdiction', fill: 1 });
    expect(log.log).toEqual([]);
    expect((await cur.filter('gone', 'IS NULL')).ok).toBe(true);
  });

  it("the values note's refusal returns a key's real values", async () => {
    const cur = new Cursor(e, c);
    await cur.start('Entity');
    const bvi = await cur.filter('jurisdiction', '=', 'BVI');
    if (!bvi.ok) throw new Error(bvi.refusal.message);
    // code is text: listed without values beyond the examples; a guess is refused with real ones.
    const r = await cur.filter('code', '=', 'C-guess');
    if (r.ok) throw new Error('expected a refusal');
    expect(r.refusal.code).toBe('unknown_value');
    expect((r.refusal.suggestions as { value: string }[]).every((x) => /^C\d+$/.test(x.value))).toBe(true);
    expect(r.refusal.suggestions.length).toBeGreaterThan(0);
  });
});
