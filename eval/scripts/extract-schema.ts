// Writes eval/prompts/t1.txt: the one-shot text2cypher prompt with the dataset's own `schema` string for
// offshoreleaks (pinned sha), followed by the question placeholder.
//   npx tsx eval/scripts/extract-schema.ts [--dir <cache dir>]
// 114 of the 115 offshoreleaks test rows carry the same schema string; the other one (instance_id_27546, a gold
// timeout, excluded from scoring) carries a shorter variant. The majority string is used for every question.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parquetReadObjects } from 'hyparquet';
import { compressors } from 'hyparquet-compressors';
import { ALIAS, DATASET_SHA } from './extract-questions';
import { T1_INSTRUCTION, T1_QUESTION_SLOT } from '../src/methods/t1';

const here = dirname(fileURLToPath(import.meta.url));
const url = `https://huggingface.co/datasets/neo4j/text2cypher-2025v1/resolve/${DATASET_SHA}/data/test.parquet`;

async function main() {
  const i = process.argv.indexOf('--dir');
  const cacheDir = i > 0 ? process.argv[i + 1]! : join(here, '..', '.cache');
  mkdirSync(cacheDir, { recursive: true });
  const file = join(cacheDir, `${DATASET_SHA}-test.parquet`);
  if (!existsSync(file)) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`download test: HTTP ${res.status}`);
    writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  }
  const buf = readFileSync(file);
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
  const rows = (await parquetReadObjects({ file: ab, compressors })) as Record<string, unknown>[];
  const counts = new Map<string, number>();
  for (const r of rows) if (r.database_reference_alias === ALIAS) counts.set(String(r.schema), (counts.get(String(r.schema)) ?? 0) + 1);
  const [schema, n] = [...counts].sort((a, b) => b[1] - a[1])[0]!;
  const out = join(here, '..', 'prompts', 't1.txt');
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${T1_INSTRUCTION}\n\nSchema:\n${schema}\n\nQuestion: ${T1_QUESTION_SLOT}\nCypher output:\n`);
  console.log(`schema used by ${n} of ${[...counts.values()].reduce((a, b) => a + b, 0)} rows (${counts.size} variants) -> ${out}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
