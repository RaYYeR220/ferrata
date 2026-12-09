import { describe, expect, it } from 'vitest';
import { compactEntry, hasLimit, normalizeValue, score, unresolvedEndpoints, type GoldEntry } from '../src/score';
import { stripLimit } from '../src/gold';

const gold = (rows: unknown[][], extra: Partial<GoldEntry> = {}): GoldEntry => ({
  id: 'q',
  status: 'ok',
  columns: rows[0] ? rows[0].map((_, i) => `c${i}`) : [],
  rows,
  ms: 1,
  fetchedAt: '2026-12-08T00:00:00Z',
  ...extra,
});
const cand = (rows: unknown[][], columns?: string[]) => ({ columns: columns ?? (rows[0] ?? []).map((_, i) => `x${i}`), rows });

describe('score', () => {
  it('set equal ignoring column names, order and duplicate rows (R1)', () => {
    const g = gold([[1, 'a'], [2, 'b'], [2, 'b']]);
    expect(score(g, cand([['b', 2], [1, 'a'], ['b', 2]], ['n', 'm']), 'MATCH (n) RETURN n.a, n.b').correct).toBe(true);
    expect(score(g, cand([[1, 'a'], [2, 'b']]), 'MATCH (n) RETURN n').reason).toBe('match');
    expect(score(g, cand([[1, 'a'], [2, 'b'], [2, 'b'], [2, 'b'], [1, 'a']]), 'MATCH (n) RETURN n').reason).toBe('match');
    expect(score(g, cand([[1, 'a']]), 'MATCH (n) RETURN n').reason).toBe('mismatch');
    expect(score(g, cand([[1, 'a'], [2, 'b'], [3, 'c']]), 'MATCH (n) RETURN n').reason).toBe('mismatch');
  });

  it('ORDER BY compares de-duplicated sequences (R1)', () => {
    const cy = 'MATCH (n) RETURN n.x ORDER BY n.x';
    const g = gold([[1], [1], [2], [3], [3]]);
    expect(score(g, cand([[1], [2], [3]]), cy).reason).toBe('match');
    expect(score(g, cand([[1], [2], [2], [3]]), cy).reason).toBe('match');
    expect(score(g, cand([[3], [2], [1]]), cy).reason).toBe('match_tie_order');
    expect(score(g, cand([[1], [2]]), cy).reason).toBe('mismatch');
  });

  it('LIMIT without ORDER BY: distinct rows inside the pool, as many as the gold distinct rows (R1)', () => {
    const cy = 'MATCH (n) RETURN n.x LIMIT 3';
    const g = gold([[1], [1], [2]], { rowsNoLimit: [[1], [1], [2], [3], [4]] });
    expect(score(g, cand([[3], [4]]), cy).correct).toBe(true);
    expect(score(g, cand([[3], [3], [4]]), cy).correct).toBe(true);
    expect(score(g, cand([[3]]), cy).correct).toBe(false);
    expect(score(g, cand([[3], [9]]), cy).correct).toBe(false);
  });

  it('order matters only with ORDER BY', () => {
    const g = gold([[1], [2], [3]]);
    expect(score(g, cand([[3], [2], [1]]), 'MATCH (n) RETURN n.x').correct).toBe(true);
    expect(score(g, cand([[3], [2], [1]]), 'MATCH (n) RETURN n.x ORDER BY n.x').reason).toBe('match_tie_order');
    expect(score(g, cand([[1], [2], [3]]), 'MATCH (n) RETURN n.x ORDER BY n.x').correct).toBe(true);
    // ORDER BY + LIMIT: ordered prefix compared
    const g2 = gold([[3], [2]]);
    expect(score(g2, cand([[3], [2]]), 'MATCH (n) RETURN n.x ORDER BY n.x DESC LIMIT 2').correct).toBe(true);
    expect(score(g2, cand([[2], [3]]), 'MATCH (n) RETURN n.x ORDER BY n.x DESC LIMIT 2').reason).toBe('match_tie_order');
  });

  it('limit without order uses superset', () => {
    const g = gold([[1], [2]], { rowsNoLimit: [[1], [2], [3], [4]] });
    const cy = 'MATCH (n) RETURN n.x LIMIT 2';
    expect(score(g, cand([[4], [3]]), cy).correct).toBe(true);
    expect(score(g, cand([[4]]), cy).correct).toBe(false);
    expect(score(g, cand([[4], [9]]), cy).correct).toBe(false);
    expect(score(g, cand([[4], [4]]), cy).correct).toBe(false); // one distinct row, gold has two
  });

  it('node normalized to node_id', () => {
    const node = { elementId: '4:abc:1', labels: ['Entity'], properties: { node_id: 42, name: 'X' } };
    expect(normalizeValue(node)).toBe(42);
    expect(normalizeValue({ type: 'officer_of', startNodeElementId: 'a', endNodeElementId: 'b' }, new Map([['a', 1], ['b', 2]]))).toEqual(['officer_of', 1, 2]);
    expect(normalizeValue(1.23456789)).toBe(1.234568);
    expect(normalizeValue(['a', node])).toEqual(['a', 42]);
    const g = gold([[42]]);
    expect(score(g, cand([[node]]), 'MATCH (n) RETURN n').correct).toBe(true);
  });

  it('excluded when gold not ok', () => {
    for (const status of ['error', 'timeout', 'empty'] as const) {
      expect(score(gold([], { status }), cand([]), 'RETURN 1')).toEqual({ correct: false, reason: 'excluded' });
    }
  });

  it('count exact', () => {
    const g = gold([[5]]);
    expect(score(g, cand([[5]]), 'MATCH (n) RETURN count(n)').correct).toBe(true);
    expect(score(g, cand([[6]]), 'MATCH (n) RETURN count(n)').correct).toBe(false);
    expect(score(g, cand([[5], [5]]), 'MATCH (n) RETURN count(n)').correct).toBe(true); // R1: duplicates ignored
    expect(score(g, null, 'MATCH (n) RETURN count(n)')).toEqual({ correct: false, reason: 'no_candidate' });
  });
});

describe('large gold digests', () => {
  const rows = Array.from({ length: 700 }, (_, i) => [i, `n${i}`]);

  it('compacts big answers to a digest that still scores exactly', () => {
    const full = gold(rows);
    const small = compactEntry(full);
    expect(small.rows).toEqual([]);
    expect(small.rowCount).toBe(700);
    expect(JSON.stringify(small).length).toBeLessThan(1000);
    const cy = 'MATCH (n) RETURN n.id, n.name';
    expect(score(small, cand([...rows].reverse()), cy).correct).toBe(true);
    expect(score(small, cand(rows.slice(1)), cy).correct).toBe(false);
    expect(score(small, cand([...rows.slice(1), [0, 'zzz']]), cy).correct).toBe(false);
    const ordered = 'MATCH (n) RETURN n.id, n.name ORDER BY n.id';
    expect(score(small, cand(rows), ordered).correct).toBe(true);
    expect(score(small, cand([...rows].reverse()), ordered).reason).toBe('match_tie_order');
  });

  it('digests carry set digests: duplicates ignored, ordered sets compared (R1)', () => {
    const dup = gold([...rows, ...rows.slice(0, 50)]);
    const small = compactEntry(dup);
    expect(small.rowCount).toBe(750);
    expect(small.distinctCount).toBe(700);
    expect(small.rowsDigest!.set).toMatch(/^[0-9a-f]{64}$/);
    const cy = 'MATCH (n) RETURN n.id, n.name';
    expect(score(small, cand(rows), cy).correct).toBe(true);
    expect(score(small, cand([...rows, ...rows]), cy).correct).toBe(true);
    expect(score(small, cand(rows.slice(1)), cy).correct).toBe(false);
    const ordered = 'MATCH (n) RETURN n.id, n.name ORDER BY n.id';
    const seq = compactEntry(gold(rows.flatMap((r) => [r, r])));
    expect(score(seq, cand(rows), ordered).reason).toBe('match');
    expect(score(seq, cand([...rows].reverse()), ordered).reason).toBe('match_tie_order');
  });

  it('a digest without set digests is refused, not guessed', () => {
    const legacy = compactEntry(gold(rows));
    delete legacy.rowsDigest!.set;
    expect(() => score(legacy, cand(rows), 'MATCH (n) RETURN n')).toThrow(/set digest/);
  });

  it('leaves small answers alone', () => {
    const g = gold([[1]]);
    expect(compactEntry(g)).toEqual(g);
  });
});

describe('endpoints, LIMIT handling and tie order', () => {
  it('resolves relationship endpoints inside maps', () => {
    const rel = { type: 'officer_of', startNodeElementId: 'a', endNodeElementId: 'b' };
    expect(unresolvedEndpoints([[{ r: rel }]])).toEqual(['a', 'b']);
    expect(normalizeValue({ r: rel }, new Map([['a', 1], ['b', 2]]))).toEqual({ r: ['officer_of', 1, 2] });
  });

  it('an unverifiable question is unverifiable without a candidate too', () => {
    const g = gold([[1], [2]], { rowsNoLimit: [[1], [2], [3]], rowsNoLimitTruncated: true });
    expect(score(g, null, 'MATCH (n) RETURN n.x LIMIT 2')).toEqual({ correct: false, reason: 'unverifiable' });
    expect(score(g, null, 'MATCH (n) RETURN n.x ORDER BY n.x LIMIT 2')).toEqual({ correct: false, reason: 'no_candidate' });
  });

  it('truncated no-limit pool is unverifiable', () => {
    const g = gold([[1], [2]], { rowsNoLimit: [[1], [2], [3]], rowsNoLimitTruncated: true });
    expect(score(g, cand([[1], [2]]), 'MATCH (n) RETURN n.x LIMIT 2')).toEqual({ correct: false, reason: 'unverifiable' });
    // ORDER BY queries do not use the pool, so they stay scorable
    expect(score(g, cand([[1], [2]]), 'MATCH (n) RETURN n.x ORDER BY n.x LIMIT 2').reason).toBe('match');
  });

  it('only the final clause LIMIT outside strings counts', () => {
    expect(hasLimit("MATCH (n {name: 'LIMIT 5'}) RETURN n")).toBe(false);
    expect(hasLimit('MATCH (n) WITH n LIMIT 3 RETURN n')).toBe(false);
    expect(hasLimit('MATCH (n) RETURN n LIMIT 3')).toBe(true);
    expect(stripLimit("MATCH (n {name: 'LIMIT 5'}) RETURN n LIMIT 3")).toBe("MATCH (n {name: 'LIMIT 5'}) RETURN n LIMIT 5000");
    expect(stripLimit('MATCH (n) WITH n LIMIT 3 RETURN n')).toBeNull();
  });
});

describe('ORDER BY tie order', () => {
  const cy = 'MATCH (n) RETURN n.x ORDER BY n.y LIMIT 2';
  it('same rows in another order is correct (match_tie_order); exact order is plain match', () => {
    const g = gold([[1], [2]]);
    expect(score(g, cand([[1], [2]]), cy).reason).toBe('match');
    expect(score(g, cand([[2], [1]]), cy)).toEqual({ correct: true, reason: 'match_tie_order' });
  });
  it('different rows at the cut-off stay incorrect', () => {
    expect(score(gold([[1], [2]]), cand([[1], [3]]), cy)).toEqual({ correct: false, reason: 'mismatch' });
  });
});
