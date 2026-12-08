// render-docs against a tiny fixture checkout: a stale number fails --check, a rendered one passes, a missing
// source renders "pending", an unknown key fails, and a pinned run that changed under its column fails.
//
//   node --test scripts/test/render.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../render-docs.mjs', import.meta.url));

const metrics = (o) => ({
  setSize: 4, n: 4, missing: 0, unverifiable: 0, scored: 4, matchTieOrder: 0,
  violationsByKind: {}, invalid: 0, timeouts: 0, empty: 0, methodErrors: 0,
  meanCalls: 1, meanTokensIn: 1000, meanTokensOut: 10, meanUsd: 0.001, meanMs: 1000, totalUsd: 0.004,
  ...o,
});

const F_LINES = [
  { qid: 'q1', method: 'F', model: 'm-small', cypher: 'MATCH (n) RETURN n', correct: true, reason: 'match', outcome: 'answered' },
  { qid: 'q2', method: 'F', model: 'm-small', cypher: 'MATCH (n) RETURN n', correct: false, reason: 'mismatch', outcome: 'answered' },
  { qid: 'q3', method: 'F', model: 'm-small', cypher: null, correct: false, reason: 'no_candidate', outcome: 'step_cap' },
  { qid: 'q4', method: 'F', model: 'm-small', cypher: null, correct: false, reason: 'no_candidate', error: 'agent: query timed out after 60s' },
];
const jsonl = (lines) => lines.map((l) => JSON.stringify(l) + '\n').join('');
const sha = (s) => createHash('sha256').update(s).digest('hex');

function fixture({ readme, pinF } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'render-docs-'));
  const put = (rel, body) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), typeof body === 'string' ? body : JSON.stringify(body, null, 1));
  };
  put('eval/results/summary.json', {
    results: {
      'small-T1': { tier: 'small', method: 'T1', split: 'test', models: ['m-small'], headline: metrics({ correct: 2, accuracy: 0.5, produced: 4, producedRate: 1, hallucinated: 1, hallucinationRate: 0.25 }) },
      'small-F': { tier: 'small', method: 'F', split: 'test', models: ['m-small'], headline: metrics({ correct: 1, accuracy: 0.25, produced: 2, producedRate: 0.5, hallucinated: 0, hallucinationRate: 0, methodErrors: 1 }) },
    },
  });
  put('eval/results/small-F.jsonl', jsonl(F_LINES));
  put('eval/gold/headline-set.json', { test: { size: 4, total: 5, items: ['q1', 'q2', 'q3', 'q4'].map((id) => ({ id, headline: true })).concat([{ id: 'q5', headline: false }]) } });
  put('scripts/facts.json', {
    render: { docs: ['README.md'] },
    eval: {
      set: 'headline',
      pins: pinF ? { 'eval/results/small-F.jsonl': pinF } : {},
      columns: {
        v1: { label: 'v1', summary: 'eval/results/summary.json', runs: { T1: 'small-T1', F: 'small-F' } },
        v2: { label: 'v2', summary: 'eval/results/v2/summary.json', runs: { T1: 'small-T1', F: 'small-F' } },
      },
    },
    measured: { openFull: '30–40 s' },
  });
  put('README.md', readme ?? '');
  return root;
}

const run = (root, ...args) => {
  const r = spawnSync(process.execPath, [SCRIPT, '--root', root, ...args], { encoding: 'utf8' });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
};
const readme = (root) => readFileSync(join(root, 'README.md'), 'utf8');

test('a stale number fails --check and names its key', (t) => {
  const root = fixture({ readme: 'F walked <!-- num:v1.F.acc -->99.9%<!-- /num --> right.\n' });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const r = run(root, '--check');
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /v1\.F\.acc/);
  assert.match(r.out, /99\.9%/);
  assert.match(r.out, /25\.0%/);
  assert.equal(readme(root), 'F walked <!-- num:v1.F.acc -->99.9%<!-- /num --> right.\n', '--check never writes');
});

test('a rendered number passes --check', (t) => {
  const root = fixture({ readme: 'F <!-- num:v1.F.acc -->?<!-- /num -->, produced <!-- num:v1.F.produced -->?<!-- /num -->, off-schema <!-- num:v1.F.offSchema -->?<!-- /num -->; open <!-- num:measured.openFull -->?<!-- /num -->.\n' });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(run(root).code, 0);
  assert.equal(readme(root), 'F <!-- num:v1.F.acc -->25.0%<!-- /num -->, produced <!-- num:v1.F.produced -->2 / 4<!-- /num -->, off-schema <!-- num:v1.F.offSchema -->0 / 4<!-- /num -->; open <!-- num:measured.openFull -->30–40 s<!-- /num -->.\n');
  const r = run(root, '--check');
  assert.equal(r.code, 0, r.out);
});

test('a missing source renders "pending", never a number', (t) => {
  const root = fixture({ readme: 'v2: <!-- num:v2.F.acc -->18.9%<!-- /num --> and <!-- num:v1.FR.acc -->x<!-- /num -->\n' });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(run(root, '--check').code, 1);
  assert.equal(run(root).code, 0);
  assert.equal(readme(root), 'v2: <!-- num:v2.F.acc -->pending<!-- /num --> and <!-- num:v1.FR.acc -->pending<!-- /num -->\n');
  assert.equal(run(root, '--check').code, 0);
});

test('an unknown key fails both modes and leaves the file alone', (t) => {
  const body = 'x <!-- num:v1.F.acurracy -->1<!-- /num --> <!-- num:v1.F.acc -->?<!-- /num -->\n';
  const root = fixture({ readme: body });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const c = run(root, '--check');
  assert.equal(c.code, 1);
  assert.match(c.out, /unknown key v1\.F\.acurracy/);
  assert.equal(run(root).code, 1);
  assert.equal(readme(root), body);
});

test('the verdict states an honest negative when the walk scores below one-shot text2cypher', (t) => {
  const root = fixture({ readme: '<!-- num:v1.verdict -->?<!-- /num -->\n<!-- num:v1.F.outcomes -->?<!-- /num -->\n<!-- num:v2.verdict -->?<!-- /num -->\n' });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(run(root).code, 0);
  const text = readme(root);
  assert.match(text, /lower than one-shot text2cypher/);
  assert.match(text, /25\.0% vs 50\.0%/);
  assert.match(text, /2 of 4 produced a query \(1 correct\)/);
  assert.match(text, /1 hit the step cap/);
  assert.match(text, /1 stopped on an engine error \(1 timeout\)/);
  assert.match(text, /<!-- num:v2\.verdict -->pending<!-- \/num -->/);
});

test('a pinned run that changed under its column fails instead of rendering', (t) => {
  const good = sha(jsonl(F_LINES));
  const ok = fixture({ readme: '<!-- num:v1.F.acc -->?<!-- /num -->\n', pinF: good });
  t.after(() => rmSync(ok, { recursive: true, force: true }));
  assert.equal(run(ok).code, 0);
  assert.match(readme(ok), /25\.0%/);

  const bad = fixture({ readme: '<!-- num:v1.F.acc -->?<!-- /num -->\n', pinF: '0'.repeat(64) });
  t.after(() => rmSync(bad, { recursive: true, force: true }));
  const r = run(bad);
  assert.equal(r.code, 1);
  assert.match(r.out, /small-F\.jsonl/);
  assert.match(readme(bad), /-->\?<!--/, 'nothing written');
});
