// Reproducible extraction of the offshoreleaks questions from neo4j/text2cypher-2025v1 (pinned sha).
//   npx tsx eval/scripts/extract-questions.ts [--dir <cache dir>]
// Writes eval/questions/offshoreleaks-{test,train-sample}.json. Network is needed only here.
import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parquetReadObjects } from 'hyparquet';
import { compressors } from 'hyparquet-compressors';
import type { Question } from '../src/types';
import { seededSample } from '../src/questions';

export const DATASET_SHA = 'd88b8a7d477c8c1809218f6c566bd31f1ad1e504';
export const ALIAS = 'neo4jlabs_demo_db_offshoreleaks';
export const SEED = 20261208;
export const SAMPLE_SIZE = 150;

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, '..', 'questions');
const url = (split: string) =>
  `https://huggingface.co/datasets/neo4j/text2cypher-2025v1/resolve/${DATASET_SHA}/data/${split}.parquet`;

/** The dataset stores Cypher with literal two-character escapes (backslash-n, backslash-quote). */
export function unescapeCypher(s: string): string {
  return s.replace(/\\n/g, '\n').replace(/\\"/g, '"');
}

export { mulberry32, seededSample } from '../src/questions';

async function load(split: string, cacheDir: string): Promise<Question[]> {
  mkdirSync(cacheDir, { recursive: true });
  const file = join(cacheDir, `${DATASET_SHA}-${split}.parquet`);
  if (!existsSync(file)) {
    const res = await fetch(url(split));
    if (!res.ok) throw new Error(`download ${split}: HTTP ${res.status}`);
    writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  }
  const buf = readFileSync(file);
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
  const rows = (await parquetReadObjects({ file: ab, compressors })) as Record<string, unknown>[];
  return rows
    .filter((r) => r.database_reference_alias === ALIAS)
    .map((r) => ({ id: String(r.instance_id), question: String(r.question), cypher: unescapeCypher(String(r.cypher)) }))
    .sort((a, b) => (a.id < b.id ? -1 : 1));
}

async function main() {
  const i = process.argv.indexOf('--dir');
  const cacheDir = i > 0 ? process.argv[i + 1]! : join(here, '..', '.cache');
  const test = await load('test', cacheDir);
  const train = await load('train', cacheDir);
  const sample = seededSample(train, SAMPLE_SIZE, SEED);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'offshoreleaks-test.json'), JSON.stringify(test, null, 2) + '\n');
  writeFileSync(join(outDir, 'offshoreleaks-train-sample.json'), JSON.stringify(sample, null, 2) + '\n');
  console.log(`test ${test.length}, train ${train.length}, sample ${sample.length}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
