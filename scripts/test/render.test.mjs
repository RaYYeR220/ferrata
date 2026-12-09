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

const T1_SUB = ['q1', 'q2', 'q3', 'q4'].map((qid, i) => ({ qid, method: 'T1', tier: 'strong', model: 'm-strong', cypher: 'MATCH (n) RETURN n', correct: i < 2, usd: 0, costNote: 'subscription' }));

function fixture({ readme, pinF, parts, strong } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'render-docs-'));
  const put = (rel, body) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), typeof body === 'string' ? body : JSON.stringify(body, null, 1));
  };
  put('eval/results/summary.json', {
    results: {
      'small-T1': { tier: 'small', method: 'T1', split: 'test', models: ['m-small'], headline: metrics({ correct: 2, accuracy: 0.5, produced: 4, producedRate: 1, hallucinated: 1, hallucinationRate: 0.25 }) },
      'small-F': { tier: 'small', method: 'F', split: 'test', models: ['m-small'], headline: metrics({ correct: 1, accuracy: 0.25, produced: 2, producedRate: 0.5, hallucinated: 0, hallucinationRate: 0, methodErrors: 1 }) },
      ...(strong ? { 'strong-T1': { tier: 'strong', method: 'T1', split: 'test', models: ['m-strong'], headline: metrics({ correct: 2, accuracy: 0.5, produced: 4, producedRate: 1, hallucinated: 0, hallucinationRate: 0, meanUsd: 0, totalUsd: 0 }) } } : {}),
    },
  });
  if (strong) put('eval/results/strong-T1.jsonl', jsonl(T1_SUB));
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
        ...(strong ? { strong: { label: 'Strong', summary: 'eval/results/summary.json', runs: { T1: 'strong-T1' } } } : {}),
      },
    },
    measured: { openFull: '30–40 s' },
  });
  if (parts) {
    put('stores/offshoreleaks/manifest.json', { node_parts: parts.map(([path, bytes]) => ({ path, rows: 1, bytes })), rel_parts: [] });
    for (const [path, bytes, present] of parts) if (present !== false) put(`stores/offshoreleaks/${path}`, 'x'.repeat(bytes));
  }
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
  assert.match(text, /25\.0% \(1 of 4\) vs 50\.0% \(2 of 4\)/);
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

test('--final fails while any marker is pending, passes once none is', (t) => {
  const pending = fixture({ readme: '<!-- num:v1.F.acc -->?<!-- /num --> <!-- num:v2.F.acc -->?<!-- /num -->\n' });
  t.after(() => rmSync(pending, { recursive: true, force: true }));
  assert.equal(run(pending).code, 0);
  assert.equal(run(pending, '--check').code, 0);
  const r = run(pending, '--final');
  assert.equal(r.code, 1);
  assert.match(r.out, /v2\.F\.acc/);

  const done = fixture({ readme: '<!-- num:v1.F.acc -->?<!-- /num -->\n' });
  t.after(() => rmSync(done, { recursive: true, force: true }));
  assert.equal(run(done).code, 0);
  assert.equal(run(done, '--final').code, 0);
});

test('a store part the manifest references but the checkout lacks fails, as does a truncated one', (t) => {
  const ok = fixture({ readme: '<!-- num:store.parts -->?<!-- /num -->\n', parts: [['nodes/a.parquet', 10], ['nodes/b.parquet', 5]] });
  t.after(() => rmSync(ok, { recursive: true, force: true }));
  assert.equal(run(ok).code, 0);
  assert.match(readme(ok), /-->2<!--/);

  const missing = fixture({ readme: '<!-- num:store.parts -->?<!-- /num -->\n', parts: [['nodes/a.parquet', 10], ['nodes/b.parquet', 5, false]] });
  t.after(() => rmSync(missing, { recursive: true, force: true }));
  const m = run(missing, '--check');
  assert.equal(m.code, 1);
  assert.match(m.out, /nodes\/b\.parquet/);

  const short = fixture({ readme: '<!-- num:store.parts -->?<!-- /num -->\n', parts: [['nodes/a.parquet', 10]] });
  t.after(() => rmSync(short, { recursive: true, force: true }));
  writeFileSync(join(short, 'stores/offshoreleaks/nodes/a.parquet'), 'version https://git-lfs');
  const s2 = run(short, '--check');
  assert.equal(s2.code, 1);
  assert.match(s2.out, /nodes\/a\.parquet/);
});

test('the at-a-glance counts: where the walks stopped, and the verdict in a few words', (t) => {
  const root = fixture({ readme: '<!-- num:v1.F.stepCap -->?<!-- /num -->|<!-- num:v1.F.engineErrors -->?<!-- /num -->|<!-- num:v1.verdictShort -->?<!-- /num -->|<!-- num:v1.state -->?<!-- /num -->|<!-- num:v2.state -->?<!-- /num -->\n' });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(run(root).code, 0);
  const [stepCap, engine, short, s1, s2] = readme(root).trim().split('|').map((x) => x.replace(/<!--[^>]*-->/g, ''));
  assert.equal(stepCap, '1 / 4');
  assert.equal(engine, '1 / 4 (1 timeout)');
  assert.equal(short, 'lower than one-shot text2cypher');
  assert.equal(s1, 'complete');
  assert.match(s2, /^in progress/);
});

test('a run billed to a subscription shows its cost as such, not as a dollar amount', (t) => {
  const root = fixture({ strong: true, readme: '<!-- num:strong.T1.usd -->?<!-- /num -->|<!-- num:strong.T1.usdPerQ -->?<!-- /num -->|<!-- num:v1.T1.usd -->?<!-- /num -->\n' });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(run(root).code, 0);
  const [total, perQ, small] = readme(root).trim().split('|').map((x) => x.replace(/<!--[^>]*-->/g, ''));
  assert.equal(total, '$0 (subscription)');
  assert.equal(perQ, '$0 (subscription)');
  assert.equal(small, '$0.004');
  assert.equal(run(root, '--check').code, 0);
});

test('a column may name a .v2 run: its numbers come from that run and its own JSONL', (t) => {
  const root = fixture({ readme: '<!-- num:sv2.F.acc -->?<!-- /num -->|<!-- num:sv2.F.outcomes -->?<!-- /num -->|<!-- num:sv2.state -->?<!-- /num -->\n' });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const summaryPath = join(root, 'eval/results/summary.json');
  const s = JSON.parse(readFileSync(summaryPath, 'utf8'));
  s.results['small-F.v2'] = { tier: 'small', method: 'F', split: 'test', models: ['m-small'], headline: metrics({ correct: 3, accuracy: 0.75, produced: 4, producedRate: 1, hallucinated: 0, hallucinationRate: 0 }) };
  writeFileSync(summaryPath, JSON.stringify(s));
  writeFileSync(join(root, 'eval/results/small-F.v2.jsonl'), jsonl(F_LINES.map((l) => ({ ...l, cypher: 'MATCH (n) RETURN n', error: undefined, outcome: 'answered' }))));
  const facts = JSON.parse(readFileSync(join(root, 'scripts/facts.json'), 'utf8'));
  facts.eval.columns.sv2 = { label: 'sv2', summary: 'eval/results/summary.json', runs: { T1: 'small-T1', F: 'small-F.v2' } };
  writeFileSync(join(root, 'scripts/facts.json'), JSON.stringify(facts));
  assert.equal(run(root).code, 0);
  const [acc, outcomes, state] = readme(root).trim().split('|').map((x) => x.replace(/<!--[^>]*-->/g, ''));
  assert.equal(acc, '75.0%');
  assert.match(outcomes, /^4 of 4 produced a query/);
  assert.equal(state, 'complete');
});

/** A fixture whose small-F and small-T1 runs are right on the given questions, with both JSONLs on disk. */
function paired({ fRight, tRight, readme, extra = {} }) {
  const root = fixture({ readme });
  const lines = (method, right) => ['q1', 'q2', 'q3', 'q4'].map((qid) => ({
    qid, method, model: 'm-small', cypher: 'MATCH (n) RETURN n', correct: right.includes(qid), reason: right.includes(qid) ? 'match' : 'mismatch', outcome: 'answered',
    columns: right.includes(qid) || qid === 'q4' ? ['n'] : ['n', 'extra'],
  }));
  writeFileSync(join(root, 'eval/gold/offshoreleaks-test.json'), JSON.stringify(['q1', 'q2', 'q3', 'q4'].map((id) => ({ id, status: 'ok', columns: ['n'], rows: [[1]] }))));
  const m = (right) => metrics({ correct: right.length, accuracy: right.length / 4, produced: 4, producedRate: 1, hallucinated: 0, hallucinationRate: 0 });
  writeFileSync(join(root, 'eval/results/small-F.jsonl'), jsonl(lines('F', fRight)));
  writeFileSync(join(root, 'eval/results/small-T1.jsonl'), jsonl(lines('T1', tRight)));
  writeFileSync(join(root, 'eval/results/summary.json'), JSON.stringify({ results: {
    'small-T1': { tier: 'small', method: 'T1', split: 'test', models: ['m-small'], headline: m(tRight) },
    'small-F': { tier: 'small', method: 'F', split: 'test', models: ['m-small'], headline: m(fRight) },
  } }));
  const facts = JSON.parse(readFileSync(join(root, 'scripts/facts.json'), 'utf8'));
  Object.assign(facts.eval, extra);
  writeFileSync(join(root, 'scripts/facts.json'), JSON.stringify(facts));
  return root;
}
const plain = (root) => readme(root).replace(/<!--[^>]*-->/g, '');

test('paired comparison from the JSONL; a lead the pairs cannot support reads "on par", never "higher"', (t) => {
  const keys = ['onlyF', 'onlyBase', 'both', 'neither', 'p'].map((k) => `<!-- num:v1.vsT1.${k} -->?<!-- /num -->`).join('|');
  const root = paired({ fRight: ['q1', 'q2', 'q4'], tRight: ['q1', 'q3'], readme: `${keys}|<!-- num:v1.verdictShort -->?<!-- /num -->\n<!-- num:v1.verdict -->?<!-- /num -->\n` });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(run(root).code, 0);
  const [cells, sentence] = plain(root).trim().split('\n');
  assert.equal(cells, '2|1|1|0|1.00|on par with one-shot text2cypher');
  assert.match(sentence, /on par with one-shot text2cypher/);
  assert.match(sentence, /within run-to-run noise/);
  assert.doesNotMatch(sentence, /higher|beats/);
});

test('a walk that trails stays "lower than", with its paired counts', (t) => {
  const root = paired({ fRight: ['q1'], tRight: ['q1', 'q2', 'q3'], readme: '<!-- num:v1.verdictShort -->?<!-- /num -->|<!-- num:v1.vsT1.text -->?<!-- /num -->\n' });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(run(root).code, 0);
  const [short, text] = plain(root).trim().split('|');
  assert.equal(short, 'lower than one-shot text2cypher');
  assert.match(text, /Ferrata alone right on 0, one-shot text2cypher alone on 2, both on 1, neither on 1 \(exact McNemar p = 0\.50\)/);
});

test('named pairs of runs and the F history are computed, not typed', (t) => {
  const root = paired({
    fRight: ['q1', 'q2'], tRight: ['q2', 'q3', 'q4'],
    extra: { pairs: { rep: { a: 'small-F', b: 'small-T1' } }, history: ['v1'] },
    readme: ['onlyA', 'onlyB', 'both', 'neither', 'flips'].map((k) => `<!-- num:pair.rep.${k} -->?<!-- /num -->`).join('|') +
      '|<!-- num:history.runs -->?<!-- /num -->|<!-- num:history.offSchemaRuns -->?<!-- /num -->|<!-- num:history.emptyRuns -->?<!-- /num -->\n',
  });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(run(root).code, 0);
  assert.equal(plain(root).trim(), '1|2|1|0|3|1|0|0');
});

test('wrong answers, and how many of them return a different set of columns from the gold', (t) => {
  const root = paired({ fRight: ['q1'], tRight: ['q1', 'q2'], readme: '<!-- num:v1.F.wrong -->?<!-- /num -->|<!-- num:v1.F.wrongColumns -->?<!-- /num -->|<!-- num:v1.T1.wrong -->?<!-- /num -->|<!-- num:v1.T1.wrongColumns -->?<!-- /num -->\n' });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(run(root).code, 0);
  // F: q2, q3, q4 wrong; q2 and q3 carry an extra column. T1: q3, q4 wrong; q3 carries one.
  assert.equal(plain(root).trim(), '3 / 4|2|2 / 4|1');
});

test('nested facts render as dotted keys; their _about notes do not', (t) => {
  const root = fixture({ readme: '<!-- num:counted.ledger.walks -->?<!-- /num -->|<!-- num:counted.ledger.routesWon -->?<!-- /num -->\n' });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const facts = JSON.parse(readFileSync(join(root, 'scripts/facts.json'), 'utf8'));
  facts.counted = { ledger: { _about: 'counted by hand', walks: 968, routesWon: 27 } };
  writeFileSync(join(root, 'scripts/facts.json'), JSON.stringify(facts));
  assert.equal(run(root).code, 0);
  assert.equal(readme(root).replace(/<!--[^>]*-->/g, '').trim(), '968|27');
  assert.equal(run(root, '--show', 'counted.ledger._about').code, 1);
});
