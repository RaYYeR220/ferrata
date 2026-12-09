// @vitest-environment happy-dom
// The Eval tab opens on the headline set, so its totals read as the README's (correct of the headline set, not of
// every question).
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { act, createElement as h } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Scoreboard, type Metrics, type ResultsIndex, type Run, type Verdict } from '../src/eval/Scoreboard';

const ok: Verdict = { c: true, r: null, p: true, v: 0, e: null };
const bad: Verdict = { c: false, r: 'rows', p: true, v: 0, e: null };
const metrics = (correct: number, setSize: number): Metrics => ({
  setSize,
  n: setSize,
  scored: setSize,
  correct,
  accuracy: correct / setSize,
  produced: setSize,
  hallucinated: 0,
  hallucinationRate: 0,
  invalid: 0,
  empty: 0,
  meanTokensIn: null,
  meanUsd: null,
  totalUsd: 0,
});
const run = (name: string, method: Run['method'], byQ: Record<string, Verdict>): Run => {
  const all = Object.values(byQ);
  const head = Object.entries(byQ).filter(([q]) => q !== 'q3');
  return {
    name,
    tier: 'small',
    method,
    models: [],
    headline: metrics(head.filter(([, v]) => v.c).length, head.length),
    goldOk: metrics(all.filter((v) => v.c).length, all.length),
    byQ,
  };
};

// Three questions, two in the headline set; the one outside it (q3) is right for every method.
const data: ResultsIndex = {
  generatedAt: '2026-12-08T00:00:00Z',
  summaryAt: null,
  sets: { headline: 2, goldOk: 3 },
  questions: [
    { id: 'q1', q: 'one', hops: 1, gold: 'rows', headline: true },
    { id: 'q2', q: 'two', hops: 2, gold: 'rows', headline: true },
    { id: 'q3', q: 'three', hops: 0, gold: 'rows', headline: false },
  ],
  runs: [run('small-F', 'F', { q1: ok, q2: bad, q3: ok }), run('small-T1', 'T1', { q1: ok, q2: ok, q3: ok }), run('small-T2', 'T2', { q1: bad, q2: bad, q3: ok })],
  columns: [{ key: 'small', label: 'Small', runs: { F: 'small-F', T1: 'small-T1', T2: 'small-T2' } }],
};

let root: Root | null = null;
let el: HTMLElement | null = null;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  el?.remove();
});

function render(): HTMLElement {
  el = document.createElement('div');
  document.body.append(el);
  root = createRoot(el);
  act(() => root!.render(h(Scoreboard, { data, error: null })));
  return el;
}

const total = (at: HTMLElement, method: string) =>
  at.querySelector(`[data-testid="total-${method}"] .sb-total-n`)!.textContent!.replace(/\s+/g, ' ').trim();

describe('the Eval tab', () => {
  it('opens on the headline set: correct of the headline questions', () => {
    const at = render();
    expect(at.querySelector('[data-testid="set-headline"]')!.className).toContain('on');
    expect(at.querySelector('[data-testid="set-headline"]')!.textContent).toBe('headline 2');
    expect(at.querySelectorAll('[data-testid="tile"]')).toHaveLength(2);
    expect(total(at, 'F')).toBe('1 / 2');
    expect(total(at, 'T1')).toBe('2 / 2');
    expect(total(at, 'T2')).toBe('0 / 2');
    expect(at.querySelector('[data-testid="total-F"]')!.textContent).toContain('accuracy 50% on the headline set');
  });

  it('switches to every question', () => {
    const at = render();
    act(() => (at.querySelector('[data-testid="set-all"]') as HTMLButtonElement).click());
    expect(at.querySelector('[data-testid="set-all"]')!.textContent).toBe('all 3');
    expect(at.querySelectorAll('[data-testid="tile"]')).toHaveLength(3);
    expect(total(at, 'F')).toBe('2 / 3');
    expect(at.querySelector('[data-testid="total-F"]')!.textContent).toContain('on gold-ok questions');
  });
});
