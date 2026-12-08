// Re-applies compactEntry to a gold file written before digests existed (idempotent).
//   npx tsx eval/scripts/compact-gold.ts test|train-sample
import { readFileSync, writeFileSync } from 'node:fs';
import { goldPath, type Split } from '../src/questions';
import { compactEntry } from '../src/score';
import type { GoldEntry } from '../src/types';

const file = goldPath(process.argv[2] as Split);
const gold = (JSON.parse(readFileSync(file, 'utf8')) as GoldEntry[]).map(compactEntry);
writeFileSync(file, JSON.stringify(gold) + '\n');
console.log(`${file}: ${gold.filter((g) => g.rowsDigest).length} digested`);
