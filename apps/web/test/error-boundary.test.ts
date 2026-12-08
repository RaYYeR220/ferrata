// @vitest-environment happy-dom
// The workbench's panes are keyed and remounted on reset; this checks the boundary's side of that contract.
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, createElement as h, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ErrorBoundary } from '../src/app/ErrorBoundary';

interface PaneState {
  broken: boolean;
  label: string;
}

/** Renders its state; throws while the state is broken (like a pane fed a bad snapshot). */
function Pane({ state }: { state: PaneState }) {
  if (state.broken) throw new Error('bad snapshot');
  return h('p', { 'data-testid': 'pane' }, state.label);
}

/** The Workbench pattern: state in a ref, the boundary keyed on a reset counter, reset = fresh state + remount. */
function Host({ remountOnReset, onError }: { remountOnReset: boolean; onError?: () => void }) {
  const state = useRef<PaneState>({ broken: true, label: 'old' });
  const [resets, setResets] = useState(0);
  return h(
    ErrorBoundary,
    {
      key: resets,
      what: 'the pane',
      onError,
      onReset: () => {
        state.current = { broken: false, label: 'fresh' };
        if (remountOnReset) setResets((n) => n + 1);
      },
    },
    h(Pane, { state: state.current }),
  );
}

let root: Root | null = null;
let el: HTMLElement;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  el?.remove();
  vi.restoreAllMocks();
});

function mount(node: ReturnType<typeof h>) {
  vi.spyOn(console, 'error').mockImplementation(() => undefined); // React and the boundary log the thrown error
  el = document.createElement('div');
  document.body.appendChild(el);
  root = createRoot(el);
  act(() => root!.render(node));
}

const resetButton = () => [...el.querySelectorAll('button')].find((b) => b.textContent === 'Reset this view')!;

describe('ErrorBoundary', () => {
  it('shows the error in place, and after a reset renders the pane from fresh state', () => {
    const onError = vi.fn();
    mount(h(Host, { remountOnReset: true, onError }));
    expect(el.querySelector('[data-testid="pane-error"]')?.textContent).toContain('Something in the pane could not be shown.');
    expect(el.textContent).toContain('bad snapshot');
    expect(onError).toHaveBeenCalledTimes(1);

    act(() => resetButton().click());
    expect(el.querySelector('[data-testid="pane-error"]')).toBeNull();
    expect(el.querySelector('[data-testid="pane"]')?.textContent).toBe('fresh');
  });

  it('a reset that does not remount the pane re-renders the same broken children (why onReset must remount)', () => {
    mount(h(Host, { remountOnReset: false }));
    act(() => resetButton().click());
    expect(el.querySelector('[data-testid="pane-error"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="pane"]')).toBeNull();
  });

  it('a new key from outside (a new walk) clears the error too', () => {
    function Outer() {
      const [walk, setWalk] = useState(0);
      return h(
        'div',
        null,
        h('button', { onClick: () => setWalk((n) => n + 1) }, 'new walk'),
        h(ErrorBoundary, { key: walk, what: 'the walk' }, h(Pane, { state: { broken: walk === 0, label: `walk ${walk}` } })),
      );
    }
    mount(h(Outer));
    expect(el.querySelector('[data-testid="pane-error"]')).not.toBeNull();
    act(() => [...el.querySelectorAll('button')].find((b) => b.textContent === 'new walk')!.click());
    expect(el.querySelector('[data-testid="pane"]')?.textContent).toBe('walk 1');
  });
});
