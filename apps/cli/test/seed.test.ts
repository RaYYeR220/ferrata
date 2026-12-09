import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Cursor, ensureLedgerSchema, loadCatalog, recordWalk, type Engine, type WalkRecord } from '@ferrata/core';
import { openNative } from '@ferrata/engine-native';
import { openFixture } from '../../../packages/core/test/fixture/open';
import { backfillGoals, relabelWonRoutes } from '../src/commands/backfill';
import { attribution, exportSeed, pickWalks, SEED_EPOCH, SeedCapError, SeedStoryError, selectSlice, STORY_WALK_ID, storyWalk, type StoryPins } from '../src/commands/seed';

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

  it.skipIf(!hasSlice)('the committed attributions are the ones the seed writes', () => {
    const m = JSON.parse(readFileSync(join(REPO, 'apps', 'web', 'public', 'seed', 'manifest.json'), 'utf8'));
    expect(m.labels.Address).toBeUndefined();
    expect(readFileSync(join(REPO, 'apps', 'web', 'public', 'seed', 'ATTRIBUTION.md'), 'utf8')).toBe(attribution(m, 'This directory'));
    expect(readFileSync(join(SLICE_STORE, 'ATTRIBUTION.md'), 'utf8')).toBe(attribution(m, 'This directory store'));
    expect(attribution({ ...m, labels: { ...m.labels, Address: 5 } }, 'This directory')).toContain('and their officers and addresses, the Wintris path');
  });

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

describe('seed replays', () => {
  const step = (i: number, op: string, ok = true) => ({ i, op, args: {}, ok, ...(ok ? {} : { refusal: 'unknown_key' as const }), frontier: 2, menuSize: 10, sawNodeIds: [3001], ms: 1 });
  // The runner writes runId `<run>.<question id>` (no questionId); the first runs wrote runId `<run>` and a questionId.
  const walk = (questionId: string, ops: [string, boolean?][], extra: Partial<WalkRecord> = {}): WalkRecord => ({
    goal: `goal of ${questionId}`, method: 'ferrata', outcome: 'answered', ms: 5,
    ...(['q-nohop', 'q-wrong'].includes(questionId) ? { runId: 'eval-test', questionId } : { runId: `eval-test.${questionId}` }),
    steps: ops.map(([op, ok], i) => step(i, op, ok ?? true)),
    pattern: { anchor: { v: 'i0', label: 'Intermediary', filters: [], nodeId: 3001 }, hops: [] },
    answerNodeIds: [1001],
    ...extra,
  });
  const ids: Record<string, string> = {};
  let e: Engine;
  let correctFile: string;
  beforeAll(async () => {
    e = await openFixture();
    await ensureLedgerSchema(e);
    const emb = new Float32Array(384).map((_, i) => (i % 5) / 5);
    for (const [q, ops] of [
      ['q-hop', [['start'], ['hop'], ['answer']]],
      ['q-hop-long', [['start'], ['hop'], ['hop'], ['hop'], ['hop'], ['hop'], ['answer']]],
      ['q-refused', [['start'], ['filter', false], ['hop'], ['answer']]],
      ['q-nohop', [['start'], ['filter'], ['answer']]],
      ['q-wrong', [['start'], ['hop'], ['answer']]],
    ] as [string, [string, boolean?][]][]) {
      ids[q] = (await recordWalk(e, walk(q, ops), emb)).walkId;
    }
    correctFile = join(tmp(), 'results.jsonl');
    const line = (qid: string, correct: boolean) => JSON.stringify({ qid, correct });
    writeFileSync(correctFile, ['q-hop', 'q-hop-long', 'q-refused', 'q-nohop'].map((q) => line(q, true)).concat(line('q-wrong', false), line('q-nohop', false)).join('\n') + '\n');
  });
  afterAll(async () => {
    await e.close();
  });

  it('picks the correct, short, clean walks that hop, fewest steps first', async () => {
    const picked = await pickWalks(e, { runId: 'eval-test', correctFile, max: 5, maxSteps: 6 });
    // q-hop-long is over the step cap, q-refused had a refused step, q-nohop never hopped (and a later line marks it wrong), q-wrong is wrong.
    expect(picked.map((w) => w.questionId)).toEqual(['q-hop']);
    expect(picked[0]).toMatchObject({ id: ids['q-hop'], steps: 3, goal: 'goal of q-hop' });
    expect(await pickWalks(e, { runId: 'eval-test', correctFile, max: 5, maxSteps: 9 })).toHaveLength(2);
    expect(await pickWalks(e, { runId: 'eval-tes', correctFile, max: 5, maxSteps: 9 })).toHaveLength(0);
    expect(await pickWalks(e, { runId: 'eval-test', correctFile, max: 1, maxSteps: 9 })).toHaveLength(1);
  });

  it('keeps only the chosen walks, adds the story walk, and is reproducible', async () => {
    const run = async (o: Parameters<typeof exportSeed>[0]) => {
      const out = join(tmp(), 'seed');
      const r = await exportSeed({ ...quiet, engine: e, out, sliceStore: null, top: 1, ...o });
      const files = readdirSync(out).sort();
      return { r, manifest: JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8')), bytes: files.map((f) => readFileSync(join(out, f)).toString('base64')) };
    };
    const all = await run({});
    expect(all.manifest.labels.Walk).toBe(5);
    const one = await run({ walkIds: [ids['q-hop']!] });
    expect(one.manifest.labels).toMatchObject({ Walk: 1, Step: 3 });
    expect(one.manifest.slice.rule).toMatch(/keeps only the 1 chosen walks\.$/);
    expect(one.manifest.slice.counts.ledgerNodes).toBe(one.manifest.labels.Walk + one.manifest.labels.Step + one.manifest.labels.Route);
    const picked = await run({ pick: { runId: 'eval-test', correctFile, max: 3, maxSteps: 9 } });
    expect(picked.manifest.labels.Walk).toBe(2);
    const story = await run({ walkIds: [ids['q-hop']!], recordStory: true });
    expect(story.manifest.labels).toMatchObject({ Walk: 2, Step: 9 });
    expect(story.manifest.labels.FerrataCatalog).toBe(1);
    expect(story.manifest.slice.rule).toMatch(/and adds the canonical story walk\.$/);
    const again = await run({ walkIds: [ids['q-hop']!], recordStory: true });
    expect(again.bytes).toEqual(story.bytes);
    expect(story.r.storyCheck?.slice.canonical).toBe(3);
    // The story walk is in the seed under its fixed id, a person's walk with the answer's query.
    expect(STORY_WALK_ID).toBe('w_story_canonical');
  });

  it('judges a question by its latest walk when a resumed run recorded it twice', async () => {
    const dup = await openFixture();
    await ensureLedgerSchema(dup);
    const rec = (q: string, ms: number, ops: [string, boolean?][]) => recordWalk(dup, walk(q, ops, { runId: `eval-dup.${q}`, ms }));
    // q1: an old walk that hops, then a newer one that does not. q2: an old one that does not, then a newer one that hops.
    const hop: [string, boolean?][] = [['start'], ['hop'], ['answer']];
    const flat: [string, boolean?][] = [['start'], ['filter'], ['answer']];
    await rec('q1', 100_000, hop);
    await rec('q1', 1, flat);
    await rec('q2', 100_000, flat);
    const q2 = (await rec('q2', 1, hop)).walkId;
    const file = join(tmp(), 'dup.jsonl');
    writeFileSync(file, [{ qid: 'q1', correct: true }, { qid: 'q2', correct: true }].map((x) => JSON.stringify(x)).join('\n') + '\n');
    expect((await pickWalks(dup, { runId: 'eval-dup', correctFile: file, max: 5, maxSteps: 6 })).map((w) => w.id)).toEqual([q2]);
    await dup.close();
  });

  it('fails on an unknown walk id', async () => {
    const err = await exportSeed({ ...quiet, engine: e, out: join(tmp(), 'seed'), sliceStore: null, top: 1, walkIds: ['w_nope'] }).catch((x) => x);
    expect(err.message).toMatch(/walkIds not in the ledger: w_nope/);
  });
});

describe('ledger backfill', () => {
  it('gives MCP-recorded strong walks and their routes the question text, once, and leaves real goals alone', async () => {
    const e = await openFixture();
    await ensureLedgerSchema(e);
    const emb = new Float32Array(384).map((_, i) => (i % 3) / 3);
    const w = (runId: string, goal: string, questionId?: string): WalkRecord => ({
      goal, method: 'ferrata', runId, ...(questionId ? { questionId } : {}), outcome: 'answered', ms: 1, steps: [],
      pattern: { anchor: { v: 'i0', label: 'Intermediary', filters: [], nodeId: 3001 }, hops: [] },
    });
    await recordWalk(e, w('eval-strong-F-v2.q2', '(unspecified)'), emb);
    await recordWalk(e, w('eval-strong-F-v2.q1', '(unspecified)'), emb); // same route as q2: the smaller question id names it
    await recordWalk(e, w('eval-strong-F.q9', '(unspecified)'));
    await recordWalk(e, w('eval-small-F-v2.q3', '(unspecified)')); // not a backfilled run
    await recordWalk(e, w('eval-strong-F-v3.q5', '(unspecified)')); // any strong version tag
    await recordWalk(e, w('eval-strong-F-v2.q4', 'a real goal', 'q4'));
    const questions = [1, 2, 3, 4, 5, 9].map((n) => ({ id: `q${n}`, question: `question ${n}` }));
    const embedText = async (s: string) => new Float32Array(384).map((_, i) => (i + s.length) / 1000);
    expect(await backfillGoals(e, questions, { dryRun: true, embedText })).toEqual({ walks: 4, routes: 1, missingQuestions: [] });
    expect((await e.query("MATCH (w:Walk) WHERE w.goal = '(unspecified)' RETURN count(w) AS c")).rows).toEqual([{ c: 5 }]);
    expect(await backfillGoals(e, questions, { embedText })).toEqual({ walks: 4, routes: 1, missingQuestions: [] });
    const walks = (await e.query('MATCH (w:Walk) RETURN w.runId AS r, w.goal AS g, w.questionId AS q ORDER BY r')).rows;
    expect(walks).toEqual([
      { r: 'eval-small-F-v2.q3', g: '(unspecified)', q: null },
      { r: 'eval-strong-F-v2.q1', g: 'question 1', q: 'q1' },
      { r: 'eval-strong-F-v2.q2', g: 'question 2', q: 'q2' },
      { r: 'eval-strong-F-v2.q4', g: 'a real goal', q: 'q4' },
      { r: 'eval-strong-F-v3.q5', g: 'question 5', q: 'q5' },
      { r: 'eval-strong-F.q9', g: 'question 9', q: 'q9' },
    ]);
    expect((await e.query('MATCH (r:Route) RETURN r.goal AS g ORDER BY g')).rows).toEqual([{ g: 'question 1' }]);
    // Idempotent; a question missing from the set is reported, not guessed.
    expect(await backfillGoals(e, questions, { embedText })).toEqual({ walks: 0, routes: 0, missingQuestions: [] });
    await recordWalk(e, w('eval-strong-F.q77', '(unspecified)'));
    expect((await backfillGoals(e, questions, { embedText })).missingQuestions).toEqual(['q77']);
    await e.close();
  });

  it('never gives a won route a test question; won routes take their first winning walk goal', async () => {
    const e = await openFixture();
    await ensureLedgerSchema(e);
    const emb = new Float32Array(384).map((_, i) => (i % 3) / 3);
    // Two route shapes: an Intermediary anchor (3001) and an Entity anchor (1001).
    const pattern = (nodeId: number) => ({ anchor: { v: 'i0', label: nodeId === 3001 ? 'Intermediary' : 'Entity', filters: [], nodeId }, hops: [] });
    const w = (runId: string, goal: string, nodeId: number): WalkRecord => ({
      goal, method: 'ferrata', runId, outcome: 'answered', ms: 1, steps: [], pattern: pattern(nodeId),
    });
    // Route A: created by a goal-less strong test walk, then won by a train walk (confirmed afterwards, so it keeps
    // the placeholder until relabelled). Route B: created by a small test walk with the test text, won by train.
    const a = await recordWalk(e, w('eval-strong-F-v2.q1', '(unspecified)', 3001), emb);
    const won = await recordWalk(e, w('eval-small-FR-v2-train.t1', 'train question 1', 3001), emb);
    await e.query('MATCH (w:Walk {id: $id}) SET w.confirmed = true WITH w MATCH (w)-[:FOLLOWED]->(r:Route) SET r.wins = r.wins + 1', { id: won.walkId });
    const b = await recordWalk(e, w('eval-small-F.q2', 'question 2', 1001), emb);
    await e.query('MATCH (r:Route {id: $id}) SET r.wins = 1', { id: b.routeId });
    await recordWalk(e, w('eval-small-FR-v2-train.t2', 'train question 2', 1001), emb);
    await e.query("MATCH (w:Walk {runId: 'eval-small-FR-v2-train.t2'}) SET w.confirmed = true");
    const questions = [1, 2].map((n) => ({ id: `q${n}`, question: `question ${n}` }));
    const embedText = async (s: string) => new Float32Array(384).map((_, i) => (i + s.length) / 1000);
    const goals = async () => (await e.query('MATCH (r:Route) RETURN r.id AS id, r.goal AS g ORDER BY id')).rows;
    // The walk gets its question; the won route does not.
    expect(await backfillGoals(e, questions, { embedText })).toEqual({ walks: 1, routes: 0, missingQuestions: [] });
    expect(await goals()).toEqual([a.routeId, b.routeId].sort().map((id) => ({ id, g: id === a.routeId ? '(unspecified)' : 'question 2' })));
    expect(await relabelWonRoutes(e, { dryRun: true, embedText })).toEqual({ routes: [a.routeId, b.routeId].sort() });
    expect(await relabelWonRoutes(e, { embedText })).toEqual({ routes: [a.routeId, b.routeId].sort() });
    expect(await goals()).toEqual([a.routeId, b.routeId].sort().map((id) => ({ id, g: id === a.routeId ? 'train question 1' : 'train question 2' })));
    expect(await relabelWonRoutes(e, { embedText })).toEqual({ routes: [] });
    await e.close();
  });
});
