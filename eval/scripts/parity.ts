// Parity check: run every OK gold Cypher on the committed Relate store and compare with Neo4j's gold.
// Opens the full store ONCE, read-only (~30 s, ~7 GB RAM).
//   npx tsx eval/scripts/parity.ts [--store stores/offshoreleaks] [--split test|train-sample|all]
process.env.RELATE_TELEMETRY = '0';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openNative } from '@ferrata/engine-native';
import type { Engine } from '@ferrata/core';
import { collectNodeIds, normalizeValue, score, unresolvedEndpoints } from '../src/score';
import { goldPath, loadQuestions, evalRoot, type Split } from '../src/questions';
import type { GoldEntry } from '../src/types';

const arg = (n: string, d: string) => {
  const i = process.argv.indexOf(n);
  return i > 0 ? process.argv[i + 1]! : d;
};
const store = arg('--store', 'stores/offshoreleaks');
const which = arg('--split', 'all');
const splits: Split[] = which === 'all' ? ['test', 'train-sample'] : [which as Split];

interface Row {
  id: string;
  split: string;
  result: 'identical' | 'different' | 'unverifiable' | 'error' | 'timeout';
  ms: number;
  detail?: string;
}

async function candidate(eng: Engine, cypher: string) {
  const r = await eng.query(cypher);
  const rows = r.rows.map((row) => (Array.isArray(row) ? row : r.columns.map((c) => (row as Record<string, unknown>)[c])));
  const ids = collectNodeIds(rows);
  const missing = unresolvedEndpoints(rows, ids);
  if (missing.length) {
    const l = await eng.query('MATCH (n) WHERE elementId(n) IN $ids RETURN elementId(n) AS eid, n.node_id AS nid', { ids: missing });
    for (const x of l.rows as unknown as Record<string, unknown>[]) ids.set(x.eid as string, x.nid);
  }
  return { columns: r.columns, rows: rows.map((row) => row.map((v) => normalizeValue(v, ids))) };
}

const t0 = performance.now();
const eng = openNative(join(process.cwd(), store), { readOnly: true, timeoutMs: 60000 });
console.log(`opened ${store} in ${((performance.now() - t0) / 1000).toFixed(1)} s`);

const results: Row[] = [];
for (const split of splits) {
  const qs = new Map(loadQuestions(split).map((q) => [q.id, q]));
  const gold = JSON.parse(readFileSync(goldPath(split), 'utf8')) as GoldEntry[];
  for (const g of gold.filter((x) => x.status === 'ok')) {
    const q = qs.get(g.id)!;
    const t = performance.now();
    let row: Row;
    try {
      const c = await candidate(eng, q.cypher);
      const s = score(g, c, q.cypher);
      row = { id: g.id, split, result: s.correct ? 'identical' : s.reason === 'unverifiable' ? 'unverifiable' : 'different', ms: 0 };
      if (s.reason === 'mismatch') row.detail = `gold ${g.rows.length} rows, relate ${c.rows.length} rows`;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      row = { id: g.id, split, result: /timeout|timed out|interrupted/i.test(msg) ? 'timeout' : 'error', ms: 0, detail: msg.slice(0, 200) };
    }
    row.ms = Math.round(performance.now() - t);
    results.push(row);
    console.log(`[${split}] ${row.id} ${row.result} ${row.ms} ms${row.detail ? ` - ${row.detail}` : ''}`);
  }
}
await eng.close();

const summary = (s: string) => {
  const r = results.filter((x) => x.split === s);
  const n = (k: Row['result']) => r.filter((x) => x.result === k).length;
  return { okGold: r.length, identical: n('identical'), different: n('different'), unverifiable: n('unverifiable'), error: n('error'), timeout: n('timeout') };
};
const out = {
  store,
  comparedAt: new Date().toISOString(),
  note: 'Every gold-ok query run on the committed Relate store (read-only), scored with the same normalized execution-match rules as the eval.',
  summary: Object.fromEntries(splits.map((s) => [s, summary(s)])),
  results,
};
writeFileSync(join(evalRoot, 'gold', 'parity.json'), JSON.stringify(out, null, 1) + '\n');
console.log(JSON.stringify(out.summary));
// Headline set: gold ok AND parity identical (unverifiable pools never qualify).
const headline: Record<string, unknown> = {
  rule: 'headline = gold status ok AND Relate parity identical AND NOT unverifiable (LIMIT without ORDER BY with a truncated no-limit pool)',
  generatedAt: out.comparedAt,
};
for (const split of splits) {
  const gold = JSON.parse(readFileSync(goldPath(split), 'utf8')) as GoldEntry[];
  const par = new Map(results.filter((r) => r.split === split).map((r) => [r.id, r.result]));
  const items = gold.map((g) => {
    const p = par.get(g.id);
    const headlineOk = g.status === 'ok' && p === 'identical';
    return { id: g.id, headline: headlineOk, reason: headlineOk ? 'ok' : g.status !== 'ok' ? `gold_${g.status}` : (p ?? 'no_parity') };
  });
  headline[split] = { size: items.filter((i) => i.headline).length, total: items.length, items };
}
writeFileSync(join(evalRoot, 'gold', 'headline-set.json'), JSON.stringify(headline, null, 1) + '\n');
console.log(splits.map((s) => `${s} headline ${(headline[s] as { size: number }).size}`).join(', '));
process.exit(0);
