import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Cursor, loadCatalog, type Engine } from '@ferrata/core';
import { openNative } from '@ferrata/engine-native';
import { openFixture } from '../../../packages/core/test/fixture/open';
import { exportSeed, SeedCapError, selectSlice } from '../src/commands/seed';

const SLICE_STORE = fileURLToPath(new URL('../../../stores/offshoreleaks-slice/', import.meta.url));
const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'ferrata-seed-'));
  dirs.push(d);
  return d;
};

let fixture: Engine;
beforeAll(async () => {
  fixture = await openFixture({ readOnly: true });
});
afterAll(async () => {
  await fixture.close();
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      /* a native handle may still hold the store on Windows */
    }
  }
});

const ids = (sel: Map<string, Set<number>>) => Object.fromEntries([...sel].map(([l, s]) => [l, [...s].sort((a, b) => a - b)]).sort());

/** The canonical walk, through the cursor: Mossack (Panama) -> intermediary_of -> Entity BVI, Shelf company. */
async function canonical(engine: Engine): Promise<number> {
  const c = new Cursor(engine, (await loadCatalog(engine))!);
  const f = await c.find('MOSSACK FONSECA & CO.');
  if (!f.ok) throw new Error(f.refusal.message);
  const panama = f.hits.find((h) => h.label === 'Intermediary' && h.props.countries === 'Panama');
  if (!panama) throw new Error('no Panama namesake');
  for (const step of [
    () => c.focus(panama.nodeId),
    () => c.hop('intermediary_of', 'out'),
    () => c.filter('jurisdiction', '=', 'BVI'),
    () => c.filter('status', '=', 'Shelf company'),
  ]) {
    const r = await step();
    if (!r.ok) throw new Error(r.refusal.message);
  }
  const a = await c.answer({ return: [{ v: 'e1', agg: 'count' }] });
  if (!a.ok) throw new Error(a.refusal.message);
  return Number(Object.values(a.result.rows[0] ?? {})[0]);
}

describe('seed slice', () => {
  it('selects every Intermediary and Other and the neighbourhoods of the top intermediaries', async () => {
    const { selection, top } = await selectSlice(fixture, { top: 1 });
    expect(top).toEqual([{ nodeId: 3001, name: 'MOSSACK FONSECA & CO.', degree: 6 }]);
    expect(ids(selection)).toEqual({
      Address: [4001],
      Entity: [1001, 1002, 1003, 1004, 1005, 1006],
      Intermediary: [3001, 3002, 3003],
      Other: [5001, 5002, 5003, 5004, 5005],
    });
  });

  it('fills the node budget with the top intermediaries in rank order, after the pins', async () => {
    const budget = await selectSlice(fixture, { top: 3, maxNodes: 16 });
    // 8 Intermediary and Other, + 7 for Mossack (3001); ALPHA (3003) would add 4 more.
    expect(budget.top.map((t) => t.nodeId)).toEqual([3001]);
    expect(budget.stoppedAt).toMatchObject({ rank: 2, nodeId: 3003, wouldBe: 19 });
    expect([...budget.selection.values()].reduce((s, x) => s + x.size, 0)).toBe(15);

    const pinned = await selectSlice(fixture, { top: 0, pins: [3003] });
    expect(pinned.pinned.map((p) => p.nodeId)).toEqual([3003]);
    expect(ids(pinned.selection)).toMatchObject({ Address: [4003], Entity: [1007, 1009, 1010] });
  });

  it('exits on a slice over the node cap and writes nothing', async () => {
    const out = join(tmp(), 'seed');
    // Every Intermediary and Other (8) must be in; the cap is below that.
    const err = await exportSeed({ engine: fixture, out, sliceStore: null, top: 1, maxNodes: 5, log: () => undefined }).catch((e) => e);
    expect(err).toBeInstanceOf(SeedCapError);
    expect(err.message).toMatch(/8 nodes > 5/);
    expect(existsSync(out)).toBe(false);
    const gz = await exportSeed({ engine: fixture, out, sliceStore: null, top: 1, maxGzBytes: 100, log: () => undefined }).catch((e) => e);
    expect(gz).toBeInstanceOf(SeedCapError);
    expect(existsSync(out)).toBe(false);
  });

  it('writes the seed and a slice store that answers the canonical walk', async () => {
    const out = join(tmp(), 'seed');
    const store = join(tmp(), 'slice');
    const r = await exportSeed({ engine: fixture, out, sliceStore: store, top: 3, log: () => undefined });
    const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
    expect(manifest).toMatchObject({ format: 'ferrata-seed/1', nodes: r.nodes, rels: r.rels });
    // The cap counts the manifest too.
    expect(r.bytes).toBe(manifest.bytes + statSync(join(out, 'manifest.json')).size);
    expect(manifest.slice).toMatchObject({ top: 3 });
    const count = async (q: string) => Number((await fixture.query(q)).rows[0]!.c);
    expect(manifest.source).toEqual({ nodes: await count('MATCH (n) RETURN count(n) AS c'), rels: await count('MATCH ()-[r]->() RETURN count(r) AS c') });
    const files = readdirSync(out).sort();
    expect(files).toEqual(['ATTRIBUTION.md', 'manifest.json', ...manifest.files.map((f: { path: string }) => f.path)].sort());
    expect(files.every((f) => f === 'manifest.json' || f === 'ATTRIBUTION.md' || /^(nodes|rels)-.+\.json\.gz$/.test(f))).toBe(true);
    expect(JSON.parse(readFileSync(join(store, 'slice.json'), 'utf8'))).toMatchObject({ nodes: r.nodes, rels: r.rels });
    expect(r.storeBytes).toBeGreaterThan(0);

    const slice = openNative(store, { readOnly: true });
    expect(await canonical(slice)).toBe(3);
    const cat = (await loadCatalog(slice))!;
    expect(cat.labels.reduce((s, l) => s + l.count, 0)).toBe(r.nodes);
    await slice.close();

    // Re-running replaces the seed files and gives the same bytes.
    const again = await exportSeed({ engine: fixture, out, sliceStore: null, top: 3, log: () => undefined });
    expect(again.bytes).toBe(r.bytes);
    expect(JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'))).toEqual(manifest);
  });

  it.skipIf(!existsSync(join(SLICE_STORE, 'manifest.json')))('the committed slice store answers the canonical walk with 612', async () => {
    const slice = openNative(SLICE_STORE, { readOnly: true });
    try {
      expect(await canonical(slice)).toBe(612);
    } finally {
      await slice.close();
    }
  }, 120_000);
});
