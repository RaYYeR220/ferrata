#!/usr/bin/env node
// Temporary entry point until the `ferrata eval` CLI exists:
//   npx tsx eval/src/cli.ts fetch-gold [--split test|train-sample|all]
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fetchGold } from './gold';
import { goldPath, loadQuestions, type Split } from './questions';

const DEMO = { url: 'https://demo.neo4jlabs.com:7473', db: 'offshoreleaks', user: 'offshoreleaks', pass: 'offshoreleaks' };

async function fetchSplit(split: Split): Promise<void> {
  const qs = loadQuestions(split);
  const gold = await fetchGold(qs, {
    ...DEMO,
    timeoutMs: 60000,
    onEntry: (e, done, total) => console.log(`[${split} ${done}/${total}] ${e.id} ${e.status} ${e.ms} ms${e.error ? ` (${e.error.slice(0, 80)})` : ''}`),
  });
  const file = goldPath(split);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(gold) + '\n');
  const counts: Record<string, number> = {};
  for (const g of gold) counts[g.status] = (counts[g.status] ?? 0) + 1;
  console.log(`${split}: ${JSON.stringify(counts)} -> ${file}`);
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  if (cmd !== 'fetch-gold') {
    console.error('usage: cli fetch-gold [--split test|train-sample|all]');
    return 2;
  }
  const i = rest.indexOf('--split');
  const which = i >= 0 ? rest[i + 1] : 'all';
  const splits: Split[] = which === 'all' ? ['test', 'train-sample'] : which === 'test' || which === 'train-sample' ? [which] : [];
  if (!splits.length) {
    console.error(`unknown split: ${which}`);
    return 2;
  }
  for (const s of splits) await fetchSplit(s);
  return 0;
}

process.exit(await main(process.argv.slice(2)));
