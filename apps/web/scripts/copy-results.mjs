#!/usr/bin/env node
// Copies the eval's results into the web build (public/results/), compacted for the page:
//   index.json  questions (verbatim, with their hop count and set), the summary, and per-run verdicts per question;
//   walks.json  every walked candidate (F, F+R) with its steps, plus the baselines' queries for the same question.
// Missing or partial results are fine: the scoreboard shows "pending" for whatever has not run.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const evalDir = join(root, 'eval');
const out = fileURLToPath(new URL('../public/results/', import.meta.url));
// The test-split runs: small and strong, first run and every `.vN`. small-FR-train answers the train sample, which the
// Eval tab has no view of, so it is skipped on purpose.
const RUN_FILE = /^(small|strong)-(T1|T2|F|FR)(?:\.v\d+)?\.jsonl$/;

const readJson = (p, fallback) => {
  try {
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return fallback;
  }
};

/** Relationship patterns in the gold query: `-[...]-`, `-->`, `<--`, `--` (parsed, approximate; capped at 3). */
function hopsOf(cypher) {
  const text = String(cypher ?? '').replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/g, "''");
  const n = (text.match(/-\[[^\]]*\]-/g) ?? []).length + (text.match(/\)\s*<?--?>?\s*\(/g) ?? []).filter((m) => m.includes('--')).length;
  return Math.min(3, n);
}

/** One JSONL run, the last line per question winning (a resumed run appends); budget stops never replace a result. */
function readRun(path) {
  const byQ = new Map();
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    let c;
    try {
      c = JSON.parse(line);
    } catch {
      continue;
    }
    if (!c?.qid) continue;
    if (c.error === 'budget' && byQ.has(c.qid)) continue;
    byQ.set(c.qid, c);
  }
  return [...byQ.values()];
}

const facts = readJson(join(root, 'scripts', 'facts.json'), {});
const questions = readJson(join(evalDir, 'questions', 'offshoreleaks-test.json'), []);
const gold = readJson(join(evalDir, 'gold', 'offshoreleaks-test.json'), []);
const headline = readJson(join(evalDir, 'gold', 'headline-set.json'), { test: { items: [] } });
const summary = readJson(join(evalDir, 'results', 'summary.json'), null);
const goldStatus = new Map(gold.map((g) => [g.id, g.status]));
const inHeadline = new Map((headline.test?.items ?? []).map((x) => [x.id, !!x.headline]));

const resultsDir = join(evalDir, 'results');
const files = existsSync(resultsDir)
  ? readdirSync(resultsDir)
      .filter((f) => RUN_FILE.test(f))
      .sort()
  : [];
const runs = [];
const walks = [];
const baselines = new Map(); // qid -> {T1, T2}
for (const f of files) {
  const [, tier, method] = RUN_FILE.exec(f);
  const cands = readRun(join(resultsDir, f));
  const name = f.replace(/\.jsonl$/, '');
  const byQ = {};
  for (const c of cands) {
    if (c.error === 'budget') continue;
    byQ[c.qid] = {
      c: c.reason === 'unverifiable' ? null : !!c.correct,
      r: c.reason ?? null,
      p: !!c.cypher,
      v: (c.violations ?? []).length,
      e: c.error ? String(c.error).split(':')[0] : null,
    };
    if ((method === 'T1' || method === 'T2') && c.cypher) {
      const b = baselines.get(c.qid) ?? {};
      b[`${tier}-${method}`] = {
        cypher: c.cypher,
        violations: c.violations ?? [],
        correct: !!c.correct,
        reason: c.reason ?? null,
        error: c.error ?? null,
        model: c.model,
      };
      baselines.set(c.qid, b);
    }
    if ((method === 'F' || method === 'FR') && Array.isArray(c.trace)) {
      walks.push({
        qid: c.qid,
        run: name,
        tier,
        method,
        model: c.model,
        outcome: c.outcome ?? null,
        correct: c.reason === 'unverifiable' ? null : !!c.correct,
        reason: c.reason ?? null,
        cypher: c.cypher ?? null,
        tokensIn: c.tokensIn ?? 0,
        tokensOut: c.tokensOut ?? 0,
        usd: c.usd ?? 0,
        ms: c.ms ?? 0,
        steps: c.trace.map((s) => ({ op: s.op, args: s.args, ok: s.ok, refusal: s.refusal ?? null, frontier: s.frontier ?? null, ms: s.ms ?? 0 })),
      });
    }
  }
  const res = summary?.results?.[name];
  runs.push({
    name,
    tier,
    method,
    models: [...new Set(cands.map((c) => c.model))],
    headline: res?.headline ?? null,
    goldOk: res?.goldOk ?? null,
    byQ,
  });
}

const qText = new Map(questions.map((q) => [q.id, q.question]));
for (const w of walks) {
  w.question = qText.get(w.qid) ?? '';
  w.baselines = baselines.get(w.qid) ?? {};
}

mkdirSync(out, { recursive: true });
const index = {
  generatedAt: new Date().toISOString(),
  summaryAt: summary?.generatedAt ?? null,
  definitions: summary?.definitions ?? null,
  sets: summary?.sets?.test ?? null,
  questions: questions.map((q) => ({
    id: q.id,
    q: q.question,
    hops: hopsOf(q.cypher),
    gold: goldStatus.get(q.id) ?? null,
    headline: inHeadline.get(q.id) ?? false,
  })),
  runs,
  // The README's columns (scripts/facts.json), so the tab labels and groups runs the way the docs do.
  columns: Object.entries(facts.eval?.columns ?? {}).map(([key, c]) => ({ key, label: c.label, runs: c.runs })),
};
writeFileSync(join(out, 'index.json'), JSON.stringify(index));
writeFileSync(join(out, 'walks.json'), JSON.stringify(walks));
const rel = (p) => p.slice(dirname(out).length - 'public'.length);
console.log(
  `results: ${questions.length} questions, ${runs.length} runs (${runs.map((r) => r.name).join(', ') || 'none yet'}), ${walks.length} walks -> ${rel(out)}`,
);
