import { beforeAll, describe, expect, it } from 'vitest';
import { buildCatalog, Cursor, frontierCypher, lastVar, type Catalog, type Engine, type Menu, type StepResult } from '@ferrata/core';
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

describe('compile invariant', () => {
  it('200 seeded random walks keep an executable, non-empty frontier after every accepted step', async () => {
    let accepted = 0;
    const unexpected: Record<string, string> = {};
    for (let w = 0; w < 200; w++) {
      const r = rng(w + 1);
      const c = new Cursor(engine, cat);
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
          const allowed =
            (move.op === 'back' && res.refusal.code === 'no_walk') ||
            (move.op === 'filterRel' && res.refusal.code === 'empty_frontier' && lastHop?.approx === true);
          const tag = `${move.op}:${res.refusal.code}`;
          if (!allowed) unexpected[tag] = res.refusal.message;
          lastHop = null;
          expect(after.pattern).toEqual(before.pattern);
          continue;
        }
        accepted++;
        // (a) the compiled frontier runs and is non-empty, and the menu reports exactly that size.
        const { cypher, params } = frontierCypher(after.pattern!);
        const n = Number((await engine.query(cypher, params)).rows[0]?.frontier ?? 0);
        expect(n).toBeGreaterThan(0);
        expect(res.menu.at.size).toBe(n);
        expect(after.frontier).toBe(n);
        expect(res.menu.at.label).toBe(lastVar(after.pattern!).label);
        expect(JSON.stringify(res.menu).length).toBeLessThanOrEqual(6000);
        menu = res.menu;
        // A hop option's rel facets describe exactly the edges of that hop, so filterRel is offered
        // right after the hop only (a later node filter or focus can leave those values behind).
        lastHop = move.hop ?? null;
      }
    }
    // Menu-derived moves are real by construction. The only refusals allowed: back() at the first
    // step (nothing to undo), and filterRel on catalog-wide facets of an unfiltered label's hop.
    expect(unexpected).toEqual({});
    expect(accepted).toBeGreaterThan(400);
  }, 120_000);

  // Task 6 adds checkGrounding; enable this then.
  it.todo('(b) checkGrounding(state().cypher) returns ok:true after every accepted step');
});
