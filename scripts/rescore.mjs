#!/usr/bin/env node
// Re-executes the cached T1/T2 candidates of the small-tier eval with the current executor and scores them
// again. No LLM calls: the candidates' Cypher comes from eval/results/small-<M>.jsonl and is run on the store
// with eval's runQuery (core's executeQuery: the statement as written, and only when its result is over
// Relate's 256 MB single-value limit, the same rows in pages). Writes eval/results/small-<M>.v2.jsonl, one line
// per question, with `rescored: {at, executor, v1}` recording the v1 outcome.
//
//   npx tsx --tsconfig eval/tsconfig.json scripts/rescore.mjs [--methods T1,T2] [--store stores/offshoreleaks]
//       [--errors-only] [--limit N] [--out-dir eval/results]
//
// --errors-only re-executes only candidates whose v1 run ended in an exec/timeout error (the others are copied).
// The store is opened read-only; it needs ~8.3 GB of RAM at peak for the full store, so check free memory first.
// A results file pinned in scripts/facts.json is never written: pass --out-dir to rescore into another directory.
process.env.RELATE_TELEMETRY = '0';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openNative } from '@ferrata/engine-native';
import { errText, isTimeout, runQuery } from '../eval/src/exec.ts';
import { compactEntry, score } from '../eval/src/score.ts';
import { assertNotPinned } from '../eval/src/run.ts';
import { DIGEST_THRESHOLD } from '../eval/src/types.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : dflt;
};
const methods = arg('methods', 'T1,T2').split(',').map((m) => m.trim()).filter(Boolean);
const store = resolve(root, arg('store', 'stores/offshoreleaks'));
const outDir = resolve(root, arg('out-dir', 'eval/results'));
const limit = Number(arg('limit', 'Infinity'));
const errorsOnly = process.argv.includes('--errors-only');
try {
  assertNotPinned(methods.map((m) => join(outDir, `small-${m}.v2.jsonl`)), undefined, 'pass --out-dir <dir> to write elsewhere');
} catch (e) {
  console.error(`rescore: ${e instanceof Error ? e.message : e}`);
  process.exit(2);
}
const EXECUTOR = 'core executeQuery with paging fallback';

const readJson = (p) => JSON.parse(readFileSync(join(root, p), 'utf8'));
const gold = new Map([...readJson('eval/gold/offshoreleaks-test.json'), ...readJson('eval/gold/offshoreleaks-train-sample.json')].map((g) => [g.id, g]));
const questions = new Map([...readJson('eval/questions/offshoreleaks-test.json'), ...readJson('eval/questions/offshoreleaks-train-sample.json')].map((q) => [q.id, q]));
const execError = (e) => typeof e === 'string' && /^(exec|timeout): /.test(e);

const t0 = performance.now();
const engine = openNative(store, { readOnly: true, timeoutMs: 60000 });
await engine.query('RETURN 1');
console.log(`rescore: opened ${store} read-only in ${((performance.now() - t0) / 1000).toFixed(1)} s`);

for (const m of methods) {
  const inFile = join(root, 'eval/results', `small-${m}.jsonl`);
  if (!existsSync(inFile)) {
    console.log(`rescore: ${inFile} missing, skipped`);
    continue;
  }
  const lines = readFileSync(inFile, 'utf8').split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));
  const out = [];
  const changed = [];
  let ran = 0;
  for (const [n, line] of lines.entries()) {
    if (n >= limit) break;
    const redo = line.cypher && (!errorsOnly || execError(line.error));
    if (!redo) {
      out.push(line);
      continue;
    }
    ran++;
    const c = { ...line };
    for (const k of ['error', 'methodError', 'columns', 'rows', 'rowCount', 'rowsDigest', 'paged', 'correct', 'reason']) delete c[k];
    // A method error (llm, budget, agent) stays; an execution error is replaced by this run's outcome.
    const methodErr = line.methodError ?? (line.error && !execError(line.error) ? line.error : undefined);
    const t = performance.now();
    let result = null;
    let runError;
    try {
      result = await runQuery(engine, line.cypher, line.params);
    } catch (e) {
      runError = errText(e);
    }
    if (runError !== undefined) {
      c.error = `${isTimeout(runError) ? 'timeout' : 'exec'}: ${runError}`.slice(0, 2000);
      if (methodErr) c.methodError = methodErr;
    } else if (methodErr) c.error = methodErr;
    const g = gold.get(line.qid);
    const q = questions.get(line.qid);
    if (g && q) {
      const s = score(g, result, q.cypher);
      c.correct = s.correct;
      c.reason = s.reason;
    }
    if (result) {
      c.columns = result.columns;
      c.rowCount = result.rows.length;
      if (result.rows.length > DIGEST_THRESHOLD) {
        c.rowsDigest = compactEntry({ id: line.qid, status: 'ok', columns: result.columns, rows: result.rows, ms: 0, fetchedAt: '' }).rowsDigest;
        c.rows = result.rows.slice(0, DIGEST_THRESHOLD);
      } else c.rows = result.rows;
      if (result.paged) c.paged = result.paged;
    }
    c.rescored = { at: new Date().toISOString(), executor: EXECUTOR, ms: Math.round(performance.now() - t), v1: { error: line.error ?? null, correct: line.correct ?? null, reason: line.reason ?? null } };
    if ((line.correct ?? false) !== (c.correct ?? false) || (line.error ?? null) !== (c.error ?? null)) {
      changed.push(`${line.qid}: ${line.correct ? 'correct' : line.reason ?? 'no score'}${line.error ? ` [${String(line.error).slice(0, 60)}]` : ''} -> ${c.correct ? 'correct' : c.reason ?? 'no score'}${c.error ? ` [${String(c.error).slice(0, 60)}]` : ''}${c.paged ? ` (paged: ${c.paged.pages} pages, ${c.paged.order} order)` : ''}`);
    }
    out.push(c);
    console.log(`  ${m} ${line.qid} ${Math.round(performance.now() - t)} ms ${c.correct ? 'correct' : c.reason ?? '-'}${c.error ? ` ${String(c.error).slice(0, 80)}` : ''}${c.paged ? ' PAGED' : ''}`);
  }
  const outFile = join(outDir, `small-${m}.v2.jsonl`);
  writeFileSync(outFile, out.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const right = (ls) => ls.filter((l) => l.correct === true).length;
  console.log(`rescore ${m}: re-executed ${ran} of ${lines.length}; correct ${right(lines.slice(0, out.length))} -> ${right(out)}; wrote ${outFile}`);
  for (const x of changed) console.log(`  changed ${x}`);
}
await engine.close();
process.exit(0);
