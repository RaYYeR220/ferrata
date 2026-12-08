// Adds set digests (ruling R1) to gold answers stored only as digests. Each such gold Cypher is run again on the
// same Neo4j demo server; the new answer must reproduce the stored multiset digest exactly, so the set digests
// describe the very answer that was fetched before. Entries that do not reproduce are reported and left alone.
//   npx tsx --tsconfig eval/tsconfig.json eval/scripts/set-digests.ts [--split test|train-sample|all]
import { readFileSync, writeFileSync } from 'node:fs';
import { fetchGold } from '../src/gold';
import { goldPath, loadQuestions, type Split } from '../src/questions';
import type { GoldEntry } from '../src/types';

const DEMO = { url: 'https://demo.neo4jlabs.com:7473', db: 'offshoreleaks', user: 'offshoreleaks', pass: 'offshoreleaks' };

async function refresh(split: Split): Promise<{ updated: number; failed: string[] }> {
  const file = goldPath(split);
  const gold = JSON.parse(readFileSync(file, 'utf8')) as GoldEntry[];
  const todo = gold.filter((g) => g.rowsDigest && !g.rowsDigest.set);
  const qs = new Map(loadQuestions(split).map((q) => [q.id, q]));
  const fresh = await fetchGold(todo.map((g) => qs.get(g.id)!), {
    ...DEMO,
    timeoutMs: 60000,
    onEntry: (e, done, total) => console.log(`[${split} ${done}/${total}] ${e.id} ${e.status} ${e.rowCount ?? e.rows.length} rows ${e.ms} ms`),
  });
  const byId = new Map(fresh.map((f) => [f.id, f]));
  const failed: string[] = [];
  let updated = 0;
  for (const g of todo) {
    const f = byId.get(g.id)!;
    if (f.status !== 'ok' || f.rowCount !== g.rowCount || f.rowsDigest?.sorted !== g.rowsDigest!.sorted || !f.rowsDigest?.set) {
      failed.push(`${g.id}: ${f.status} ${f.rowCount ?? f.rows.length} rows, stored ${g.rowCount}${f.error ? ` (${f.error.slice(0, 80)})` : ''}`);
      continue;
    }
    g.rowsDigest = { ...g.rowsDigest!, set: f.rowsDigest.set, orderedSet: f.rowsDigest.orderedSet };
    g.distinctCount = f.distinctCount;
    updated++;
  }
  writeFileSync(file, JSON.stringify(gold) + '\n');
  return { updated, failed };
}

const i = process.argv.indexOf('--split');
const which = i > 0 ? process.argv[i + 1]! : 'all';
const splits: Split[] = which === 'all' ? ['test', 'train-sample'] : [which as Split];
for (const s of splits) {
  const r = await refresh(s);
  console.log(`${s}: ${r.updated} updated, ${r.failed.length} not reproduced${r.failed.length ? `:\n  ${r.failed.join('\n  ')}` : ''}`);
}
