import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { StoreLockedError } from '@ferrata/core';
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

  it('a nested transaction fails fast instead of waiting for itself (8c fix round 1)', async () => {
    const e = await openFixture();
    await expect(e.transaction!(async () => e.transaction!(async () => 1))).rejects.toThrow(/nested transaction/);
    expect(await e.transaction!(async (t) => (await t.query('RETURN 1 AS x')).rows[0]?.x)).toBe(1);
  });

  it('profile returns dbHits', async () => {
    const e = await openFixture();
    expect(e.profile).toBeDefined();
    const p = await e.profile!('MATCH (n:Entity) WHERE n.jurisdiction = $j RETURN count(n) AS c', { j: 'BVI' });
    expect(p.rows[0]?.c).toBe(5);
    expect(p.dbHits).toBeGreaterThan(0);
    expect(p.ms).toBeGreaterThanOrEqual(0);
  });
});
