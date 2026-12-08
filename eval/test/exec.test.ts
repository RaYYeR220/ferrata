import { describe, expect, it } from 'vitest';
import { openNative } from '@ferrata/engine-native';
import { runQuery } from '../src/exec';

/** An in-memory store whose single values are capped at `bytes` (Relate's expression memory limit, read at open). */
function openSmallValues(bytes: number) {
  const before = process.env.RELATE_EXPRESSION_MEMORY_LIMIT;
  process.env.RELATE_EXPRESSION_MEMORY_LIMIT = String(bytes);
  try {
    return openNative(':memory:');
  } finally {
    if (before === undefined) delete process.env.RELATE_EXPRESSION_MEMORY_LIMIT;
    else process.env.RELATE_EXPRESSION_MEMORY_LIMIT = before;
  }
}

describe("runQuery: every method's candidate gets core's paging fallback (8c fix round 1)", () => {
  it('a candidate over the value limit is read in pages and marked; too many rows is a too_costly error', async () => {
    const e = openSmallValues(200_000);
    await e.query("UNWIND range(1, 1200) AS i CREATE (:Entity {node_id: i, note: reduce(s = '', k IN range(1, 40) | s + 'note......')})");
    await expect(e.query('MATCH (e:Entity) RETURN e')).rejects.toThrow(/single value/);
    const r = await runQuery(e, 'MATCH (e:Entity) RETURN e');
    expect(r.columns).toEqual(['e']);
    expect(r.rows.map((x) => x[0]).sort((a, b) => Number(a) - Number(b))).toEqual(Array.from({ length: 1200 }, (_, i) => i + 1));
    expect(r.paged).toMatchObject({ order: 'engine', cypher: 'MATCH (e:Entity) RETURN e', statement: 'MATCH (e:Entity)\nRETURN e\nSKIP $__skip\nLIMIT $__limit' });
    await expect(runQuery(e, 'MATCH (e:Entity) RETURN e', {}, { maxRows: 100 })).rejects.toThrow(/^too_costly: the result is over the engine's 256 MB value limit and the result has 1,200 rows/);
    const small = await runQuery(e, 'MATCH (e:Entity) RETURN count(e) AS n');
    expect(small).toEqual({ columns: ['n'], rows: [[1200]] });
  });
});
