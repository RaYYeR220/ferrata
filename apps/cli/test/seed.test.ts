import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Cursor, loadCatalog, type Engine } from '@ferrata/core';
import { openNative } from '@ferrata/engine-native';
import { openFixture } from '../../../packages/core/test/fixture/open';
import { exportSeed, SEED_EPOCH, SeedCapError, SeedStoryError, selectSlice, storyWalk, type StoryPins } from '../src/commands/seed';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const SLICE_STORE = join(REPO, 'stores', 'offshoreleaks-slice');
const hasSlice = existsSync(join(SLICE_STORE, 'manifest.json'));
const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'ferrata-seed-'));
  dirs.push(d);
  return d;
};

/** The fixture's story: Mossack (3001) with its companies, officers and addresses; O'BRIEN with its neighbours. */
const FIXTURE_STORY: StoryPins = { intermediaries: [3001], names: ["O'BRIEN HOLDINGS"] };
const quiet = { log: () => undefined, story: FIXTURE_STORY };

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
  it('selects Intermediary and Other, the story with officers and addresses, then top intermediaries until the cap', async () => {
    const sel = await selectSlice(fixture, { top: 3, maxNodes: 40, story: FIXTURE_STORY });
    // (a) 8; (c) Mossack's 6 companies, their 16 officers and 4 addresses, and O'BRIEN's address 4004.
    expect(sel.counts).toEqual({ base: 8, ledger: 0, story: 27, top: 0, total: 35 });
    expect(sel.story.intermediaries).toEqual([{ nodeId: 3001, label: 'Intermediary', name: 'MOSSACK FONSECA & CO.' }]);
    expect(sel.story.named).toEqual([{ nodeId: 2001, label: 'Officer', name: "O'BRIEN HOLDINGS" }]);
    // (d) Mossack is #1 and adds nothing new; ALPHA (3003) would add 3 companies, 6 officers and an address.
    expect(sel.top.map((t) => t.nodeId)).toEqual([3001]);
    expect(sel.stoppedAt).toMatchObject({ rank: 2, nodeId: 3003, wouldBe: 45 });
    expect(ids(sel.selection)).toMatchObject({
      Address: [4001, 4002, 4003, 4004, 4007],
      Entity: [1001, 1002, 1003, 1004, 1005, 1006],
      Intermediary: [3001, 3002, 3003],
    });
    expect(ids(sel.selection).Officer).toHaveLength(16);

    const all = await selectSlice(fixture, { top: 3, story: FIXTURE_STORY });
    expect(all.top.map((t) => t.nodeId)).toEqual([3001, 3003, 3002]);
    expect(all.counts).toEqual({ base: 8, ledger: 0, story: 27, top: 14, total: 49 });
  });

  it('fails on a story node the store does not have, naming near ones', async () => {
    const err = await selectSlice(fixture, { story: { intermediaries: [], names: ['MOSSACK FONSECA & CO'] } }).catch((e) => e);
    expect(err).toBeInstanceOf(SeedStoryError);
    expect(err.message).toMatch(/not in the store; near: .*MOSSACK FONSECA & CO\./);
  });

  it('walks the story: the canonical count and the officers of those companies', async () => {
    const r = await storyWalk(fixture, 3001);
    expect(r.canonical).toBe(3);
    // The three BVI shelf companies (1001-1003) have three officers each, nine officers under eight names.
    expect(r.officers.reduce((s, o) => s + o.companies, 0)).toBe(9);
    expect(r.officers).toHaveLength(8);
    expect(r.officers.map((o) => o.name)).toContain("O'BRIEN HOLDINGS");
  });

  it('exits on a slice over the node cap and writes nothing', async () => {
    const out = join(tmp(), 'seed');
    // Everything but the top intermediaries must be in (35 nodes), with room for the catalog.
    const err = await exportSeed({ ...quiet, engine: fixture, out, sliceStore: null, top: 1, maxNodes: 520 }).catch((e) => e);
    expect(err).toBeInstanceOf(SeedCapError);
    expect(err.message).toMatch(/35 nodes \(\+ the catalog\) > 520/);
    expect(existsSync(out)).toBe(false);
    const gz = await exportSeed({ ...quiet, engine: fixture, out, sliceStore: null, top: 1, maxGzBytes: 100 }).catch((e) => e);
    expect(gz).toBeInstanceOf(SeedCapError);
    expect(existsSync(out)).toBe(false);
  });

  it('refuses to replace a directory that is not a store', async () => {
    const dir = tmp();
    writeFileSync(join(dir, 'notes.txt'), 'keep me');
    const err = await exportSeed({ ...quiet, engine: fixture, out: join(tmp(), 'seed'), sliceStore: dir, top: 1 }).catch((e) => e);
    expect(err.message).toMatch(/refusing to replace .*\(no manifest\.json\)/);
    expect(readFileSync(join(dir, 'notes.txt'), 'utf8')).toBe('keep me');
  });

  it('writes the seed with its catalog, and a slice store the story walks the same on', async () => {
    const out = join(tmp(), 'seed');
    const store = join(tmp(), 'slice');
    const r = await exportSeed({ ...quiet, engine: fixture, out, sliceStore: store, top: 3 });
    const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
    expect(manifest).toMatchObject({ format: 'ferrata-seed/1', nodes: r.nodes, rels: r.rels, catalog: true, banner: r.banner });
    expect(r.banner).toBe('browser slice · story-centred 49 of 58 nodes');
    expect(manifest.slice).toMatchObject({ counts: { base: 8, story: 27, top: 14, total: 49 }, top: [{ nodeId: 3001 }, { nodeId: 3003 }, { nodeId: 3002 }] });
    expect(manifest.slice.rule).toMatch(/induced subgraph/);
    expect(manifest.labels.FerrataCatalog).toBe(1);
    // The cap counts the manifest too.
    expect(r.bytes).toBe(manifest.bytes + statSync(join(out, 'manifest.json')).size);
    const count = async (q: string) => Number((await fixture.query(q)).rows[0]!.c);
    expect(manifest.source).toEqual({ nodes: await count('MATCH (n) RETURN count(n) AS c'), rels: await count('MATCH ()-[r]->() RETURN count(r) AS c') });
    const files = readdirSync(out).sort();
    expect(files).toEqual(['ATTRIBUTION.md', 'manifest.json', ...manifest.files.map((f: { path: string }) => f.path)].sort());
    expect(JSON.parse(readFileSync(join(store, 'slice.json'), 'utf8'))).toMatchObject({ nodes: r.nodes, rels: r.rels, banner: r.banner });
    expect(r.storyCheck?.slice).toEqual(r.storyCheck?.source);
    expect(r.storeBytes).toBeGreaterThan(0);

    const slice = openNative(store, { readOnly: true });
    expect(await canonical(slice)).toBe(3);
    expect(await storyWalk(slice, 3001)).toEqual(r.storyCheck!.source);
    // The induced subgraph: every relationship between two slice nodes, e.g. all officer_of into Mossack's companies.
    const io = await slice.query('MATCH (:Officer)-[r:officer_of]->(e:Entity) WHERE e.node_id <= 1006 RETURN count(r) AS c');
    expect(io.rows).toEqual([{ c: 16 }]);
    await slice.close();

    // The shipped catalog is dated from the source (the fixture has no catalog: the epoch), not the clock.
    expect(manifest.slice.catalogBuiltAt).toBe(SEED_EPOCH);
    const bytes = () => Object.fromEntries(readdirSync(out).map((f) => [f, readFileSync(join(out, f)).toString('base64')]));
    const first = bytes();
    // Re-running replaces the seed files with the same bytes, catalog included.
    const again = await exportSeed({ ...quiet, engine: fixture, out, sliceStore: null, top: 3 });
    expect(again.nodes).toBe(r.nodes);
    expect(bytes()).toEqual(first);
  });

  it.skipIf(!hasSlice)('the committed slice store answers the canonical walk with 612 and keeps the officers of the story', async () => {
    const slice = openNative(SLICE_STORE, { readOnly: true });
    try {
      expect(await canonical(slice)).toBe(612);
      const story = await storyWalk(slice);
      expect(story.canonical).toBe(612);
      expect(story.officers.slice(0, 3).map((o) => o.name)).toEqual(['FIRST SHAREHOLDERS LIMITED', 'CUSTODIAN LTD.', 'CONSTANT LTD.']);
      const recorded = JSON.parse(readFileSync(join(SLICE_STORE, 'slice.json'), 'utf8'));
      expect(story).toEqual(recorded.slice.storyWalk);
    } finally {
      await slice.close();
    }
  }, 120_000);

  it.skipIf(!hasSlice)('a clone of the slice store (its tracked files only) opens read-only', async () => {
    const files = execFileSync('git', ['ls-files', '-z', 'stores/offshoreleaks-slice'], { cwd: REPO, encoding: 'utf8' }).split('\0').filter(Boolean);
    expect(files).toEqual(expect.arrayContaining(['stores/offshoreleaks-slice/.relate.lock', 'stores/offshoreleaks-slice/wal/.relate.lock', 'stores/offshoreleaks-slice/manifest.json']));
    expect(files.some((f) => /wal\/\d+\.log$/.test(f))).toBe(true);
    const clone = join(tmp(), 'slice');
    for (const f of files) {
      const to = join(clone, f.replace(/^stores\/offshoreleaks-slice\//, ''));
      mkdirSync(dirname(to), { recursive: true });
      copyFileSync(join(REPO, f), to);
    }
    const slice = openNative(clone, { readOnly: true });
    try {
      expect(await canonical(slice)).toBe(612);
    } finally {
      await slice.close();
    }
  }, 120_000);
});
