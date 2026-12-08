import { describe, expect, it } from 'vitest';
import type { Refusal } from '@ferrata/core';
import { fixitsOf } from '../src/fixits';

const refusal = (code: Refusal['code'], suggestions: unknown[]): Refusal => ({ code, message: 'm', suggestions });

describe('fix-its from a refusal', () => {
  it('reads string suggestions (bad_answer) as plain chips, without throwing', () => {
    const xs = fixitsOf(refusal('bad_answer', ['i0', 'e1', 7, null, true]), 'answer');
    expect(xs.map((x) => [x.kind, x.text])).toEqual([
      ['quiet', 'i0'],
      ['quiet', 'e1'],
      ['quiet', '7'],
      ['quiet', 'true'],
    ]);
    expect(xs.every((x) => x.step === undefined)).toBe(true);
  });

  it('turns a real value into a filter of the same kind as the refused step', () => {
    const [node] = fixitsOf(refusal('unknown_value', [{ key: 'jurisdiction', value: 'BVI', count: 612 }]), 'filter');
    expect(node).toMatchObject({ kind: 'step', value: 'BVI', count: 612, step: ['filter', { key: 'jurisdiction', op: '=', value: 'BVI' }] });
    const [rel] = fixitsOf(refusal('unknown_value', [{ key: 'link', value: 'shareholder of', count: 3 }]), 'filterRel');
    expect(rel!.step).toEqual(['filterRel', { key: 'link', op: '=', value: 'shareholder of' }]);
  });

  it('turns hop, label and sample suggestions into the step they name', () => {
    const xs = fixitsOf(
      refusal('not_in_frontier', [
        { type: 'officer_of', dir: 'in', label: 'Officer', nodes: 3 },
        { label: 'Entity', count: 802817 },
        { nodeId: 10085204, name: 'NORTHERN LIGHT FINANCE LTD.', degree: 4 },
      ]),
      'focus',
    );
    expect(xs.map((x) => x.step)).toEqual([
      ['hop', { type: 'officer_of', dir: 'in', label: 'Officer' }],
      ['start', { label: 'Entity' }],
      ['focus', { nodeId: 10085204 }],
    ]);
    expect(xs[2]).toMatchObject({ value: '10085204', count: 4 });
    expect(xs[2]!.text).toContain('NORTHERN LIGHT FINANCE LTD.');
  });

  it('shows key suggestions quietly, and skips what it cannot read', () => {
    const xs = fixitsOf(refusal('unknown_key', [{ key: 'jurisdiction', kind: 'enum', fill: 1 }, [1, 2], {}, undefined]), 'filter');
    expect(xs.map((x) => [x.kind, x.text])).toEqual([['quiet', 'jurisdiction']]);
  });

  it('keeps at most eight', () => {
    expect(
      fixitsOf(
        refusal(
          'bad_answer',
          Array.from({ length: 20 }, (_, i) => `v${i}`),
        ),
        'answer',
      ),
    ).toHaveLength(8);
  });

  it('survives a refusal without suggestions', () => {
    expect(fixitsOf({ code: 'no_walk', message: 'm' } as unknown as Refusal, 'look')).toEqual([]);
  });
});
