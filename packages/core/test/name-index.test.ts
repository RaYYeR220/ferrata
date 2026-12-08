import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { NameIndex, nameTokens } from '@ferrata/core';
import { openFixture } from './fixture/open';

const entries = [
  { nodeId: 1, label: 'Intermediary', name: 'MOSSACK FONSECA & CO.' },
  { nodeId: 2, label: 'Intermediary', name: 'MOSSACK FONSECA & CO.' },
  { nodeId: 3, label: 'Officer', name: 'MOSSACK FONSECA & CO.' },
  { nodeId: 4, label: 'Entity', name: 'MOSSACK FONSECA & CO. (BAHAMAS) LIMITED' },
  { nodeId: 5, label: 'Officer', name: "O'BRIEN HOLDINGS" },
  { nodeId: 6, label: 'Officer', name: 'SMITH & SONS' },
  { nodeId: 7, label: 'Officer', name: 'SMITH AND SONS' },
  { nodeId: 8, label: 'Officer', name: 'SVEN ÅBERG' },
  { nodeId: 9, label: 'Entity', name: 'FONSECA HOLDINGS' },
  { nodeId: 10, label: 'Address', name: 'Road Town, Tortola, British Virgin Islands' },
  // One node under two labels is reported once.
  { nodeId: 11, label: 'Officer', name: 'DUAL ROLE LTD' },
  { nodeId: 11, label: 'Intermediary', name: 'DUAL ROLE LTD' },
];
const ix = NameIndex.fromEntries(entries);
const ids = (xs: { nodeId: number }[]) => xs.map((x) => x.nodeId);

describe('NameIndex', () => {
  it('tokenizes like the fulltext analyzer: lower-case letter/digit runs', () => {
    expect(nameTokens("MOSSACK FONSECA & CO. (B.V.I.) O'BRIEN Åberg")).toEqual(['mossack', 'fonseca', 'co', 'b', 'v', 'i', 'o', 'brien', 'åberg']);
  });

  it('returns every exact namesake, whatever the candidate limit', () => {
    const r = ix.search('MOSSACK FONSECA & CO.', { candidates: 1 });
    expect(ids(r.exact)).toEqual([1, 2, 3]);
    expect(r.exact.map((x) => x.label)).toEqual(['Intermediary', 'Intermediary', 'Officer']);
    expect(ids(r.ranked)).toEqual([4]);
  });

  it('handles quotes, ampersands and unicode as plain text', () => {
    expect(ids(ix.search("O'BRIEN HOLDINGS", { candidates: 5 }).exact)).toEqual([5]);
    const amp = ix.search('SMITH & SONS', { candidates: 5 });
    expect(ids(amp.exact)).toEqual([6]);
    expect(ids(amp.ranked)).toEqual([7]);
    expect(ids(ix.search('sven åberg', { candidates: 5 }).ranked)).toEqual([8]);
    expect(ix.search('&&', { candidates: 5 })).toEqual({ exact: [], ranked: [] });
    expect(ids(ix.search('  SVEN ÅBERG ', { candidates: 5 }).exact)).toEqual([8]);
  });

  it('ranks names holding every word by how much of the name the query covers', () => {
    const r = ix.search('mossack fonseca', { candidates: 10 });
    expect(r.exact).toEqual([]);
    // 'MOSSACK FONSECA & CO.' (3 words) before the 5-word BAHAMAS name; FONSECA HOLDINGS lacks 'mossack'.
    expect(ids(r.ranked)).toEqual([1, 2, 3, 4]);
    expect(r.ranked[0]!.score).toBeCloseTo(2 / 3);
  });

  it('falls back to the most words matched when no name holds them all', () => {
    const r = ix.search('FONSECA BAHAMAS', { candidates: 10 });
    expect(ids(r.ranked)).toEqual([4]);
    const or = ix.search('FONSECA ZANZIBAR', { candidates: 2 });
    expect(ids(or.ranked)).toEqual([9, 1]);
  });

  it('filters by label and reports a node under two labels once', () => {
    expect(ids(ix.search('MOSSACK FONSECA & CO.', { label: 'Officer', candidates: 5 }).exact)).toEqual([3]);
    expect(ix.search('x', { label: 'Nope', candidates: 5 })).toEqual({ exact: [], ranked: [] });
    expect(ix.search('DUAL ROLE LTD', { candidates: 5 }).exact).toEqual([{ nodeId: 11, label: 'Officer', name: 'DUAL ROLE LTD', score: 1 }]);
  });

  it('builds from a store, names and addresses, one entry per labelled node', async () => {
    const engine = await openFixture({ fulltext: false });
    const built = await NameIndex.build(engine, ['Entity', 'Officer', 'Intermediary', 'Address', 'Other']);
    expect(built.size).toBe(10 + 26 + 3 + 14 + 5);
    expect(ids(built.search('MOSSACK FONSECA & CO.', { candidates: 5 }).exact)).toEqual([3001, 3002]);
    expect(ids(built.search('tortola', { candidates: 5 }).ranked).sort()).toEqual([4002, 4007]);
    expect(built.buildMs).toBeGreaterThan(0);
    expect(built.approxBytes()).toBeGreaterThan(0);
  });

  it('is browser-safe: no node: imports', () => {
    const src = readFileSync(new URL('../src/name-index.ts', import.meta.url), 'utf8');
    expect(src).not.toMatch(/from ['"]node:/);
  });
});
