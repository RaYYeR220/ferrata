import { beforeAll, describe, expect, it } from 'vitest';
import {
  buildCatalog, confirmWalk, embed, ensureLedgerSchema, recallRoutes, recordWalk, routeSignature, compile, writeCatalog,
  type Engine, type Pattern, type StepRecord, type WalkRecord,
} from '@ferrata/core';
import { openFixture } from './fixture/open';

const canonical = (value = 'BVI'): Pattern => ({
  anchor: {
    v: 'i0', label: 'Intermediary',
    filters: [{ key: 'name', op: '=', value: 'MOSSACK FONSECA & CO.' }, { key: 'countries', op: '=', value: 'Panama' }],
  },
  hops: [{
    r: 'r1', type: 'intermediary_of', dir: 'out', relFilters: [],
    target: {
      v: 'e1', label: 'Entity',
      filters: [{ key: 'jurisdiction', op: '=', value }, { key: 'status', op: '=', value: 'Shelf company' }],
    },
  }],
});

const steps = (): StepRecord[] => [
  { i: 0, op: 'find', args: { text: 'MOSSACK FONSECA & CO.' }, ok: true, frontier: 2, menuSize: 3, sawNodeIds: [3001, 3002], ms: 4 },
  { i: 1, op: 'hop', args: { type: 'intermediary_of' }, ok: true, frontier: 6, menuSize: 5, sawNodeIds: [1001, 1002, 1003, 1004, 1005, 1006, 1007], ms: 7 },
  { i: 2, op: 'filter', args: { key: 'jurisdiction', value: 'bvi' }, ok: false, refusal: 'unknown_value', frontier: null, menuSize: 0, sawNodeIds: [], ms: 1 },
];

const walk = (over: Partial<WalkRecord> = {}): WalkRecord => {
  const pattern = canonical();
  const { cypher, params } = compile(pattern);
  return {
    goal: 'How many BVI shelf companies did Mossack Fonseca in Panama set up?',
    method: 'ferrata', model: 'test', steps: steps(), pattern, outcome: 'answered',
    cypher, params, answerNodeIds: [1001, 1002, 1003], ms: 123, ...over,
  };
};

let engine: Engine;
const count = async (cypher: string, params?: Record<string, unknown>) =>
  Number((await engine.query(cypher, params)).rows[0]?.n ?? 0);

beforeAll(async () => {
  engine = await openFixture();
  await ensureLedgerSchema(engine);
}, 60000);

describe('ledger', () => {
  it('embed is deterministic', async () => {
    const a = await embed('a');
    const b = await embed('a');
    expect(a).toHaveLength(384);
    expect(Array.from(a)).toEqual(Array.from(b));
  }, 60000);

  it('signature strips values', () => {
    expect(routeSignature(canonical('BVI'))).toBe(routeSignature(canonical('SAM')));
    expect(routeSignature(canonical())).toContain('intermediary_of');
    expect(routeSignature(canonical())).not.toContain('BVI');
  });

  it('records a walk atomically', async () => {
    const emb = await embed(walk().goal);
    const r = await recordWalk(engine, walk(), emb);
    expect(r.routeId).toBeTruthy();
    expect(await count('MATCH (w:Walk {id: $id})-[:STEP]->(s:Step) RETURN count(s) AS n', { id: r.walkId })).toBe(3);
    expect(await count('MATCH (:Walk {id: $id})-[:FOLLOWED]->(:Route) RETURN count(*) AS n', { id: r.walkId })).toBe(1);
    expect(await count('MATCH (:Walk {id: $id})-[:ANSWERED_WITH]->(d) RETURN count(d) AS n', { id: r.walkId })).toBe(3);
    // focus + 5 samples per step: step 1 had 7 ids
    expect(await count('MATCH (:Walk {id: $id})-[:STEP {i: 1}]->(s)-[:SAW]->(d) RETURN count(d) AS n', { id: r.walkId })).toBe(6);
    const refused = await engine.query('MATCH (:Walk {id: $id})-[:STEP {i: 2}]->(s:Step) RETURN s.refused AS r', { id: r.walkId });
    expect(refused.rows[0]?.r).toBe('unknown_value');
  }, 60000);

  it('SAW links real nodes', async () => {
    expect(await count('MATCH (:Step)-[:SAW]->(i:Intermediary) RETURN count(*) AS n')).toBeGreaterThanOrEqual(1);
    expect(await count('MATCH (:Step)-[:SAW]->(x) WHERE x:Walk OR x:Step OR x:Route RETURN count(*) AS n')).toBe(0);
  });

  it('failed write leaves nothing', async () => {
    const before = await count('MATCH (w:Walk) RETURN count(w) AS n');
    const bad = walk({ goal: 'bad', steps: [...steps(), { ...steps()[0]!, i: 3, args: { x: 1n } as unknown }] });
    await expect(recordWalk(engine, bad, await embed('bad'))).rejects.toThrow();
    expect(await count('MATCH (w:Walk) RETURN count(w) AS n')).toBe(before);
    expect(await count('MATCH (s:Step) RETURN count(s) AS n')).toBe(3);
  }, 60000);

  it('issues no SAW query for a step without ids, and never scans all nodes', async () => {
    const log: string[] = [];
    const counting: Engine = { ...engine, query: (c, p) => (log.push(c), engine.query(c, p)) };
    counting.transaction = (fn) => engine.transaction!(() => fn(counting));
    await recordWalk(counting, walk({ goal: 'noids', steps: [steps()[2]!], answerNodeIds: [] }));
    expect(log.some((q) => q.includes('SAW') || q.includes('ANSWERED_WITH') || q.includes('db.labels'))).toBe(false);
    log.length = 0;
    await recordWalk(counting, walk({ goal: 'ids' }), undefined, { labels: ['Intermediary', 'Entity'] });
    expect(log.filter((q) => q.includes(':SAW'))).toHaveLength(2);
    expect(log.some((q) => /MATCH \(d\)/.test(q))).toBe(false);
  }, 60000);

  it('confirmWalk on an unknown id returns false', async () => {
    expect(await confirmWalk(engine, 'w_nope')).toBe(false);
  });

  it('refuses a read-only engine', async () => {
    await expect(recordWalk({ ...engine, readOnly: true }, walk())).rejects.toThrow(/read-only/);
  });

  it('wins need confirmation', async () => {
    const goal = walk().goal;
    const q = await embed(goal);
    expect(await recallRoutes(engine, q, 3, 1)).toEqual([]);
    const walkId = (await engine.query('MATCH (w:Walk) RETURN w.id AS id LIMIT 1')).rows[0]!.id as string;
    await confirmWalk(engine, walkId);
    const hits = await recallRoutes(engine, q, 3, 1);
    expect(hits).toHaveLength(1);
    expect(hits[0]!.score).toBeGreaterThan(0.5);
    expect(hits[0]!.wins).toBe(1);
    expect(hits[0]!.uses).toBe(1);
    expect(hits[0]!.steps.map((s) => s.op)).toEqual(['find', 'hop']) // refused steps are not part of the route;
    expect(hits[0]!.template).toContain('intermediary_of');
    expect(await count('MATCH (w:Walk {id: $id}) WHERE w.confirmed = true RETURN count(w) AS n', { id: walkId })).toBe(1);
  }, 60000);

  it('same signature merges into one route; win:true counts', async () => {
    const r = await recordWalk(engine, walk({ win: true }), await embed(walk().goal));
    expect(await count('MATCH (r:Route) RETURN count(r) AS n')).toBe(1);
    const row = (await engine.query('MATCH (r:Route {id: $id}) RETURN r.uses AS u, r.wins AS w', { id: r.routeId })).rows[0]!;
    expect([Number(row.u), Number(row.w)]).toEqual([2, 2]);
  }, 60000);

  it("a route's first win gives it the winning walk's goal; later wins keep it", async () => {
    const e = await openFixture();
    try {
      await ensureLedgerSchema(e);
      const goalOf = async () => (await e.query('MATCH (r:Route) RETURN r.goal AS g')).rows.map((r) => r.g);
      await recordWalk(e, walk({ goal: 'the creating walk' }), await embed('the creating walk'));
      await recordWalk(e, walk({ goal: 'the winning walk', win: true }), await embed('the winning walk'));
      expect(await goalOf()).toEqual(['the winning walk']);
      const [hit] = await recallRoutes(e, await embed('the winning walk'), 1, 1);
      expect(hit!.score).toBeGreaterThan(0.99);
      await recordWalk(e, walk({ goal: 'a second win', win: true }), await embed('a second win'));
      expect(await goalOf()).toEqual(['the winning walk']);
    } finally {
      await e.close();
    }
  }, 60000);

  it('resolves SAW and answers on data labels only, never catalog or ledger labels', async () => {
    await writeCatalog(engine, await buildCatalog(engine));
    const log: string[] = [];
    const counting: Engine = { ...engine, query: (c, p) => (log.push(c), engine.query(c, p)) };
    counting.transaction = (fn) => engine.transaction!(() => fn(counting));
    await recordWalk(counting, walk({ goal: 'labels' }));
    const lookups = log.filter((q) => q.includes(':SAW') || q.includes(':ANSWERED_WITH'));
    expect(lookups.length).toBeGreaterThan(0);
    for (const l of ['FerrataCatalog', 'FLabel', 'FRelType', 'FProp', 'Walk', 'Step', 'Route']) {
      expect(lookups.some((q) => q.includes(`MATCH (n:${l})`))).toBe(false);
    }
    expect(lookups.some((q) => q.includes('MATCH (n:Intermediary)'))).toBe(true);
  }, 60000);
});
