import { beforeAll, describe, expect, it } from 'vitest';
import { buildCatalog, Cursor, frontierCypher, isWholeLabel, lastVar, checkGrounding, type Catalog, type Engine, type Menu, type StepResult } from '@ferrata/core';
import { openFixture } from './fixture/open';

let engine: Engine;
let cat: Catalog;

beforeAll(async () => {
  engine = await openFixture({ readOnly: true });
  cat = await buildCatalog(engine);
});

/** mulberry32: small, seedable, good enough to pick menu items. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = <T>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;

type Move = { op: string; run: (c: Cursor) => Promise<StepResult>; hop?: Menu['hops'][number] };

/** Every move is read off the current menu: real top values, real hops, real samples. */
function moves(menu: Menu, lastHop: Menu['hops'][number] | null): Move[] {
  const out: Move[] = [];
  for (const f of menu.props) {
    for (const t of f.top ?? []) out.push({ op: 'filter', run: (c) => c.filter(f.key, '=', t.value) });
  }
  for (const h of menu.hops) out.push({ op: 'hop', run: (c) => c.hop(h.type, h.dir, h.label), hop: h });
  for (const rp of lastHop?.relProps ?? []) {
    for (const t of rp.top) out.push({ op: 'filterRel', run: (c) => c.filterRel(rp.key, '=', t.value) });
  }
  for (const s of menu.samples) out.push({ op: 'focus', run: (c) => c.focus(s.nodeId) });
  out.push({ op: 'back', run: (c) => c.back() });
  return out;
}

/** Existence of the frontier, the way a large store can afford to check it. */
async function exists(pattern: NonNullable<ReturnType<Cursor['state']>['pattern']>): Promise<boolean> {
  const { cypher, params } = frontierCypher(pattern);
  const base = cypher.slice(0, cypher.lastIndexOf('\nRETURN '));
  return (await engine.query(`${base}\nRETURN 1 AS ok LIMIT 1`, params)).rows.length === 1;
}

/**
 * Seeded random walks whose every move is read off the current menu. After every accepted step:
 * (b) checkGrounding(state().cypher) is ok. (a) the frontier exists (LIMIT 1), and the compiled count matches the menu's size, or exceeds it
 * when the menu says sizeCapped. Refused steps leave the pattern unchanged.
 */
async function walks(n: number, seed: number, opts: ConstructorParameters<typeof Cursor>[2]) {
  let accepted = 0;
  let sampled = 0;
  const unexpected: Record<string, string> = {};
  for (let w = 0; w < n; w++) {
    const r = rng(seed + w);
    const c = new Cursor(engine, cat, opts);
    const first = await c.start(pick(r, cat.labels).name);
    if (!first.ok) throw new Error(first.refusal.message);
    let menu = first.menu;
    let lastHop: Menu['hops'][number] | null = null;
    const steps = 1 + Math.floor(r() * 5);
    for (let i = 0; i < steps; i++) {
      const options = moves(menu, lastHop);
      const move = pick(r, options);
      const before = c.state();
      const res = await move.run(c);
      const after = c.state();
      if (!res.ok) {
        // Approx options (whole label, or a sampled frontier) come from the catalog and may be empty here.
        const allowed =
          (move.op === 'back' && res.refusal.code === 'no_walk') ||
          (move.op === 'filterRel' && res.refusal.code === 'empty_frontier' && lastHop?.approx === true) ||
          (move.op === 'hop' && res.refusal.code === 'empty_frontier' && move.hop?.approx === true && !isWholeLabel(before.pattern!));
        if (!allowed) unexpected[`${move.op}:${res.refusal.code}`] = res.refusal.message;
        lastHop = null;
        expect(after.pattern).toEqual(before.pattern);
        continue;
      }
      accepted++;
      if (res.menu.sampled) sampled++;
      expect(await exists(after.pattern!)).toBe(true);
      const { cypher, params } = frontierCypher(after.pattern!);
      const count = Number((await engine.query(cypher, params)).rows[0]?.frontier ?? 0);
      if (res.menu.at.sizeCapped) expect(count).toBeGreaterThan(res.menu.at.size);
      else expect(res.menu.at.size).toBe(count);
      expect(after.frontier).toBe(res.menu.at.size);
      // (b) the compiled Cypher is grounded in the catalog.
      const g = checkGrounding(after.cypher!, cat);
      expect(g.violations).toEqual([]);
      expect(res.menu.at.label).toBe(lastVar(after.pattern!).label);
      expect(JSON.stringify(res.menu).length).toBeLessThanOrEqual(6000);
      menu = res.menu;
      // A hop option's rel facets describe exactly the edges of that hop, so filterRel is offered
      // right after the hop only (a later node filter or focus can leave those values behind).
      lastHop = move.hop ?? null;
    }
  }
  return { accepted, sampled, unexpected };
}

describe('compile invariant', () => {
  it('200 seeded random walks keep an executable, non-empty frontier after every accepted step', async () => {
    const { accepted, unexpected } = await walks(200, 1, undefined);
    expect(unexpected).toEqual({});
    expect(accepted).toBeGreaterThan(400);
  }, 120_000);

  it('the same holds when frontiers are sampled and sizes capped (thresholds lowered to the fixture)', async () => {
    const { accepted, sampled, unexpected } = await walks(100, 1000, { sampleAbove: 2, sizeCap: 3 });
    expect(unexpected).toEqual({});
    expect(accepted).toBeGreaterThan(200);
    // Seeded moves come off the menus, so this count moves with menu content (19 after 8e round 1 reordered keys).
    expect(sampled).toBeGreaterThan(15);
  }, 120_000);

});
