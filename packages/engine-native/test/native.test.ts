import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { buildCatalog, Cursor, ensureLedgerSchema, recordWalk, StoreLockedError } from '@ferrata/core';
import { openNative } from '@ferrata/engine-native';
import { openFixture } from '../../core/test/fixture/open';

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      /* the handle may still hold files on Windows */
    }
  }
});

describe('native engine', () => {
  it('queries rows', async () => {
    const e = await openFixture();
    // The fixture has two Intermediaries named exactly 'MOSSACK FONSECA & CO.' and a third, differently named one.
    const r = await e.query('MATCH (n:Intermediary {name: $n}) RETURN count(n) AS c', { n: 'MOSSACK FONSECA & CO.' });
    expect(r.columns).toEqual(['c']);
    expect(r.rows[0]?.c).toBe(2);
  });

  it('fixture honours the canonical facts', async () => {
    const e = await openFixture();
    const walk = await e.query(
      `MATCH (:Intermediary {node_id: 3001, countries: $c})-[:intermediary_of]->(n:Entity)
       WHERE n.jurisdiction = $j AND n.status = $s RETURN count(n) AS c`,
      { c: 'Panama', j: 'BVI', s: 'Shelf company' },
    );
    expect(walk.rows[0]?.c).toBe(3);
    const j = await e.query('MATCH (n:Entity) RETURN n.jurisdiction AS j, count(n) AS c ORDER BY j');
    expect(j.rows).toEqual([{ j: 'BVI', c: 5 }, { j: 'PMA', c: 2 }, { j: 'SAM', c: 3 }]);
    const o = await e.query('MATCH (o:Officer {name: $n})-[r:officer_of]->(x:Entity)<-[:intermediary_of]-(:Intermediary {countries: $c}) RETURN r.link AS l', {
      n: "O'BRIEN HOLDINGS",
      c: 'Panama',
    });
    expect(o.rows).toEqual([{ l: 'shareholder of' }]);
  });

  it('read-only refuses writes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ferrata-ro-'));
    dirs.push(dir);
    const w = openNative(dir);
    await w.query('CREATE (:T {x: 1})');
    await w.close();
    const ro = openNative(dir, { readOnly: true });
    expect(ro.readOnly).toBe(true);
    await expect(ro.query('CREATE (:T {x: 2})')).rejects.toThrow();
  });

  it('second writer gets StoreLockedError', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ferrata-lock-'));
    dirs.push(dir);
    const first = openNative(dir);
    expect(first.readOnly).toBe(false);
    let err: unknown;
    try {
      openNative(dir);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(StoreLockedError);
    expect((err as StoreLockedError).hint).toContain('--read-only');
  });

  it('a checkpointed store has manifest.json at its root', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ferrata-man-'));
    dirs.push(dir);
    const w = openNative(dir);
    await w.query('CREATE (:T {x: 1})');
    await w.close(); // checkpoints
    expect(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'))).toHaveProperty('format_version');
    expect(() => openNative(dir)).toThrow(StoreLockedError);
  });

  it('junk directory is not reported as locked', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ferrata-junk-'));
    dirs.push(dir);
    writeFileSync(join(dir, 'junk.bin'), 'not a store');
    let err: unknown;
    try {
      openNative(dir);
    } catch (e) {
      err = e;
    }
    expect(err).toBeDefined();
    expect(err).not.toBeInstanceOf(StoreLockedError);
  });

  it('a transaction begins and commits only with no query in flight; transactions run one at a time', async () => {
    // Relate's synchronous begin()/commit() throw while an async query runs on the connection (a background
    // name-index build racing a ledger write in `ui --record`).
    const e = await openFixture();
    const slow = e.query('UNWIND range(1, 3000000) AS i RETURN count(i) AS c');
    const one = e.transaction!(async (t) => {
      await t.query('CREATE (:TxProbe {x: 1})');
      return 'one';
    });
    const two = e.transaction!(async (t) => {
      await t.query('CREATE (:TxProbe {x: 2})');
      return 'two';
    });
    expect((await slow).rows[0]?.c).toBe(3000000);
    expect([await one, await two]).toEqual(['one', 'two']);
    expect((await e.query('MATCH (n:TxProbe) RETURN n.x AS x ORDER BY x')).rows).toEqual([{ x: 1 }, { x: 2 }]);
    // A failed transaction rolls back and the next one still runs.
    await expect(e.transaction!(async (t) => (await t.query('CREATE (:TxProbe {x: 3})'), Promise.reject(new Error('boom'))))).rejects.toThrow('boom');
    expect((await e.query('MATCH (n:TxProbe) RETURN count(n) AS c')).rows[0]?.c).toBe(2);
  });

  it('a nested transaction fails fast instead of waiting for itself', async () => {
    const e = await openFixture();
    await expect(e.transaction!(async () => e.transaction!(async () => 1))).rejects.toThrow(/nested transaction/);
    expect(await e.transaction!(async (t) => (await t.query('RETURN 1 AS x')).rows[0]?.x)).toBe(1);
  });

  it('plain queries from another session never run inside an open transaction', async () => {
    const e = await openFixture();
    // Session A: a two-statement transaction with a pause in between (a ledger write).
    const a = e.transaction!(async (t) => {
      await t.query('CREATE (:TxSession {n: 1})');
      await new Promise((r) => setTimeout(r, 30));
      await t.query('CREATE (:TxSession {n: 2})');
      return 'a';
    });
    // Session B, meanwhile: reads of the probe and a statement that fails, which must not fail A's transaction.
    const b = (async () => {
      const seen: number[] = [];
      for (let i = 0; i < 10; i++) {
        seen.push(Number((await e.query('MATCH (p:TxSession) RETURN count(p) AS c')).rows[0]?.c));
        await e.query('RETURN nosuchfunction(1)').catch(() => undefined);
      }
      return seen;
    })();
    expect(await a).toBe('a');
    // B asked after A: it waited for the commit and never saw half of it.
    expect(await b).toEqual(Array.from({ length: 10 }, () => 2));
    expect((await e.query('MATCH (p:TxSession) RETURN count(p) AS c')).rows[0]?.c).toBe(2);
  });

  it('a walk recorded in one session while another walks the same store: both complete (mcp --http --record)', async () => {
    const e = await openFixture();
    const cat = await buildCatalog(e);
    await ensureLedgerSchema(e);
    const walker = async (goal: string) => {
      const c = new Cursor(e, cat, { goal });
      await c.start('Entity');
      await c.filter('jurisdiction', '=', 'BVI');
      await c.hop('officer_of', 'in', 'Officer');
      await c.look();
      const s = c.state();
      return recordWalk(e, { goal, method: 'ferrata', steps: s.steps, pattern: s.pattern, outcome: 'gave_up', ms: 1 });
    };
    const reader = async () => {
      for (let i = 0; i < 20; i++) {
        await e.query('MATCH (n:Entity) RETURN count(n) AS c');
        await e.query('RETURN nosuchfunction(1)').catch(() => undefined);
      }
    };
    const [w1, w2] = await Promise.all([walker('session one'), walker('session two'), reader(), reader()]);
    expect(w1!.walkId).not.toBe(w2!.walkId);
    const rows = (await e.query("MATCH (w:Walk) WHERE w.goal STARTS WITH 'session ' RETURN w.goal AS goal, w.steps AS steps ORDER BY goal")).rows;
    expect(rows).toEqual([{ goal: 'session one', steps: 4 }, { goal: 'session two', steps: 4 }]);
  });

  it('a transaction body that never settles is rolled back by the watchdog, and the others go on', async () => {
    const e = openNative(':memory:', { txBodyMs: 200 });
    let resume!: () => void;
    let late: Promise<unknown> | undefined;
    const tx = e.transaction!(async (t) => {
      await t.query('CREATE (:TxWatch {n: 1})');
      await new Promise<void>((r) => (resume = r)); // never settles on its own
      late = t.query('CREATE (:TxWatch {n: 2})');
      await late;
    });
    const plain = e.query('MATCH (w:TxWatch) RETURN count(w) AS c');
    await expect(tx).rejects.toThrow(/transaction body ran past 200 ms; rolled back/);
    expect((await plain).rows[0]?.c).toBe(0);
    // The expired body's later statement is refused, not run outside the transaction.
    resume();
    await new Promise((r) => setTimeout(r, 20));
    await expect(late!).rejects.toThrow(/transaction ended/);
    expect((await e.query('MATCH (w:TxWatch) RETURN count(w) AS c')).rows[0]?.c).toBe(0);
    expect(await e.transaction!(async (t) => (await t.query('RETURN 1 AS x')).rows[0]?.x)).toBe(1);
  });

  it('a commit that fails releases the gate; a waiting plain query and profile then run', async () => {
    const e = await openFixture();
    const tx = e.transaction!(async (t) => {
      await t.query('CREATE (:TxFail {n: 1})');
      // A failing statement inside the transaction makes Relate refuse the commit.
      await t.query('RETURN nosuchfunction(1)').catch(() => undefined);
      return 'body done';
    });
    const plain = e.query('MATCH (f:TxFail) RETURN count(f) AS c');
    const prof = e.profile!('MATCH (f:TxFail) RETURN count(f) AS c');
    await expect(tx).rejects.toThrow(/rollback required/);
    expect((await plain).rows[0]?.c).toBe(0);
    expect((await prof).rows[0]?.c).toBe(0);
  });

  it('profile from another session waits for an open transaction too', async () => {
    const e = await openFixture();
    const tx = e.transaction!(async (t) => {
      await t.query('CREATE (:TxProfile {n: 1})');
      await new Promise((r) => setTimeout(r, 30));
      await t.query('CREATE (:TxProfile {n: 2})');
    });
    const prof = e.profile!('MATCH (p:TxProfile) RETURN count(p) AS c');
    await tx;
    expect((await prof).rows[0]?.c).toBe(2);
  });

  it('profile returns dbHits', async () => {
    const e = await openFixture();
    expect(e.profile).toBeDefined();
    const p = await e.profile!('MATCH (n:Entity) WHERE n.jurisdiction = $j RETURN count(n) AS c', { j: 'BVI' });
    expect(p.rows[0]?.c).toBe(5);
    expect(p.dbHits).toBeGreaterThan(0);
    expect(p.ms).toBeGreaterThanOrEqual(0);
  });

  it("explain gives Relate's class of a statement and the procedures it calls, and runs nothing", async () => {
    const e = await openFixture();
    const count = async () => Number((await e.query('MATCH (n) RETURN count(n) AS c')).rows[0]?.c);
    const before = await count();
    const cases: [string, string, string[]][] = [
      ['MATCH (n:Entity) WHERE n.jurisdiction = $j RETURN count(n) AS c', 'r', []],
      ['CALL db.labels() YIELD label RETURN label', 'r', ['db.labels']],
      ['CALL dbms.components()', 'r', ['dbms.components']],
      ['MATCH (n) SET n.x = 1', 'w', []],
      ['INSERT (:X)', 'w', []],
      ['MATCH (n) DETACH DELETE n', 'w', []],
      ["MATCH (n) CALL `apoc.create.addLabels`(n, ['Pwn']) YIELD node RETURN node", 'rw', []],
      ["LOAD CSV FROM 'file:///x.csv' AS r RETURN r", 'rw', []],
      ['CREATE INDEX probe_x FOR (n:X) ON (n.a)', 's', []],
    ];
    for (const [cypher, queryType, procedures] of cases) {
      expect(await e.explain!(cypher, { j: 'BVI' }), cypher).toMatchObject({ queryType, procedures, namespace: 'neo4j' });
    }
    // SHOW and TERMINATE plan as a Catalog operator; USE system moves the statement to the system graph.
    expect((await e.explain!('SHOW SETTINGS')).operators).toEqual(['Catalog']);
    expect((await e.explain!("TERMINATE TRANSACTIONS 'x'")).operators).toEqual(['Catalog']);
    expect(await e.explain!('USE system SHOW DATABASES')).toMatchObject({ queryType: 'r', namespace: 'system' });
    expect(await count()).toBe(before);
    expect((await e.query("CALL db.labels() YIELD label WHERE label IN ['X', 'Pwn'] RETURN label")).rows).toEqual([]);
    expect((await e.query("SHOW INDEXES YIELD name WHERE name = 'probe_x' RETURN name")).rows).toEqual([]);
  });
});
