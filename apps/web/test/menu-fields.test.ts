// @vitest-environment happy-dom
// The workbench's consumers of the cursor menu: the namesake pin guard and the absent / notInSample lines.
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, createElement as h } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { Catalog, FindHit, Menu } from '@ferrata/core';
import { MenuPanel } from '../src/app/MenuPanel';
import { WalkSession } from '../src/walk';

const menu = (over: Partial<Menu> = {}): Menu =>
  ({
    at: { v: 'i0', label: 'Intermediary', size: 2 },
    hops: [],
    props: [{ key: 'countries', fill: 1, kind: 'enum', top: [{ value: 'Panama', count: 1 }] }],
    samples: [],
    ...over,
  }) as Menu;

describe('workbench cursor budget', () => {
  it('is built with a human-sized menu budget, so keys keep their values', () => {
    const s = new WalkSession({ engine: {} as never, catalog: { labels: [], props: [] } as unknown as Catalog, remote: null });
    expect((s as unknown as { cursor: { maxChars: number } }).cursor.maxChars).toBe(50_000);
  });
});

describe('namesake pin guard', () => {
  const catalog = { labels: [], props: [{ ownerKind: 'node', owner: 'Intermediary', key: 'name', kind: 'text', fill: 1 }] } as unknown as Catalog;
  const hit = { nodeId: 7, label: 'Intermediary', name: 'X', props: { countries: 'Panama' } } as unknown as FindHit;

  async function steps(m: Menu): Promise<string[]> {
    const s = new WalkSession({ engine: {} as never, catalog, remote: null });
    const seen: string[] = [];
    vi.spyOn(s as unknown as { step: (op: string, a: Record<string, unknown>) => Promise<unknown> }, 'step').mockImplementation(async (op, a) => {
      seen.push(op === 'filter' ? `filter ${String(a.key)}` : op);
      return op === 'filter' && a.key === 'name' ? { ok: true, menu: m } : { ok: true, menu: menu({ at: { v: 'i0', label: 'Intermediary', size: 1 } }) };
    });
    await s.pick(hit);
    return seen;
  }

  it('pins by a value that is unique in the whole frontier', async () => {
    expect(await steps(menu())).toEqual(['start', 'filter name', 'filter countries']);
  });

  it('does not trust a count of 1 read from a sample: it focuses the node instead', async () => {
    expect(await steps(menu({ sampled: { of: 5000, used: 2000 } }))).toEqual(['start', 'filter name', 'focus']);
  });
});

describe('MenuPanel absent keys', () => {
  let root: Root | null = null;
  let el: HTMLElement;
  beforeAll(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });
  afterEach(() => {
    act(() => root?.unmount());
    el?.remove();
  });
  const render = (m: Menu) => {
    el = document.createElement('div');
    document.body.appendChild(el);
    root = createRoot(el);
    act(() => root!.render(h(MenuPanel, { catalog: {} as Catalog, frames: [], menu: m, refused: null, busy: false, readOnly: true })));
  };

  it('lists keys no frontier node holds on one muted line', () => {
    render(menu({ absent: ['a', 'b', 'c'] }));
    expect(el.querySelector('[data-testid="absent-keys"]')?.textContent).toBe('not on this frontier: a, b, c');
    expect(el.querySelector('[data-testid="not-in-sample-keys"]')).toBeNull();
  });

  it('shows how to get the values of keys listed without them', () => {
    render(menu({ values: 'filter a key with = to see its real values' }));
    expect(el.querySelector('[data-testid="menu-values-hint"]')?.textContent).toBe('filter a key with = to see its real values');
  });

  it('on a sampled frontier says so, and keeps the "facets from the first N of M" note', () => {
    render(menu({ sampled: { of: 5000, used: 2000 }, notInSample: ['x', 'y'] }));
    expect(el.querySelector('[data-testid="not-in-sample-keys"]')?.textContent).toBe('not in the sample: x, y');
    expect(el.querySelector('.card-note')?.textContent).toContain('facets from the first 2,000 of 5,000');
  });
});
