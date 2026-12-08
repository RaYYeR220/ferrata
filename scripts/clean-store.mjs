#!/usr/bin/env node
// Makes a Relate directory store committable:
//   - deletes Parquet parts that manifest.json does not reference (superseded checkpoint generations);
//   - deletes stray .relate.writer markers (a writer leaves them behind; a read-only open does not need them);
//   - checks what a read-only open of a clone needs: manifest parts, .relate.lock, wal/.relate.lock and a
//     fully checkpointed WAL segment (header only);
//   - asserts every file is <= 90 MB and the store is <= 400 MB.
// Exits 1 with a list of problems otherwise. Run it only when no process has the store open.
//
//   node scripts/clean-store.mjs stores/offshoreleaks
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const MAX_FILE = 90 * 1000 * 1000;
const MAX_TOTAL = 400 * 1000 * 1000;
/** A WAL segment with nothing after its 8-byte magic ("MDBWAL01") holds no un-checkpointed writes. */
const WAL_HEADER = 8;

const dir = process.argv[2];
if (!dir) {
  console.error('usage: node scripts/clean-store.mjs <store-dir>');
  process.exit(2);
}
const mb = (n) => `${(n / 1e6).toFixed(1)} MB`;
const rel = (p) => relative(dir, p).split(sep).join('/');

function walk(d) {
  const out = [];
  for (const e of readdirSync(d, { withFileTypes: true })) {
    const p = join(d, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else if (e.isFile()) out.push(p);
  }
  return out;
}

let manifest;
try {
  manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
} catch (e) {
  console.error(`clean-store: ${dir} has no readable manifest.json (${e instanceof Error ? e.message : e})`);
  process.exit(1);
}
const parts = [...(manifest.node_parts ?? []), ...(manifest.rel_parts ?? [])].map((p) => String(p.path).replace(/\\/g, '/'));
const referenced = new Set(parts);
const problems = [];

// Before deleting anything: pending WAL writes mean a writer may be running (a part it is writing would not
// be in the manifest yet), or one exited without a checkpoint. Either way the store is not ready to commit.
const wal = existsSync(join(dir, 'wal')) ? readdirSync(join(dir, 'wal')).filter((n) => n.endsWith('.log')) : [];
for (const n of wal) {
  const size = statSync(join(dir, 'wal', n)).size;
  if (size > WAL_HEADER) {
    console.error(`clean-store: wal/${n} holds ${size - WAL_HEADER} bytes of un-checkpointed writes; a writer is running, or it exited`);
    console.error('  without a checkpoint. Stop it, or open the store writable once and close it cleanly, then rerun. Nothing deleted.');
    process.exit(1);
  }
}

let freed = 0;
let removed = 0;
for (const f of walk(dir)) {
  const r = rel(f);
  const name = r.split('/').at(-1);
  if (name === '.relate.writer' || (r.endsWith('.parquet') && !referenced.has(r))) {
    freed += statSync(f).size;
    rmSync(f);
    removed++;
    console.log(`  deleted ${r}`);
  }
}

for (const p of parts) if (!existsSync(join(dir, p))) problems.push(`manifest part missing: ${p}`);
for (const m of ['.relate.lock', 'wal/.relate.lock']) {
  if (!existsSync(join(dir, m))) problems.push(`missing ${m} (a read-only open of a clone needs it)`);
}
if (wal.length === 0) problems.push('no wal/*.log segment (a read-only open of a clone needs one)');

const files = walk(dir).map((f) => ({ path: rel(f), size: statSync(f).size })).sort((a, b) => b.size - a.size);
const total = files.reduce((s, f) => s + f.size, 0);
for (const f of files) if (f.size > MAX_FILE) problems.push(`${f.path} is ${mb(f.size)} (> ${mb(MAX_FILE)})`);
if (total > MAX_TOTAL) problems.push(`store is ${mb(total)} (> ${mb(MAX_TOTAL)})`);

console.log(`clean-store: removed ${removed} file(s), ${mb(freed)}`);
console.log(`clean-store: ${files.length} files, total ${mb(total)}; largest ${files[0]?.path ?? '-'} ${mb(files[0]?.size ?? 0)}`);
console.log(`clean-store: ${referenced.size} manifest parts (${manifest.node_parts?.length ?? 0} node, ${manifest.rel_parts?.length ?? 0} rel)`);
if (problems.length) {
  console.error('clean-store: FAILED');
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}
console.log('clean-store: ok');
