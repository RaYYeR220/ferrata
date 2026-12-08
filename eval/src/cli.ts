#!/usr/bin/env node
// `ferrata eval` until the CLI wraps it. Run from the repo root:
//   npx tsx --tsconfig eval/tsconfig.json eval/src/cli.ts <command>
//   fetch-gold [--split test|train-sample|all]
//   pilot [--store <dir>] [--fresh]
//   run --tier small --method T1|T2|F|FR [--model <id>] [--record] [--store <dir>] [--fresh] [--repeat] [--limit <n>] [--ids a,b]
//   report
//   balance
// The small tier calls Venice (VENICE_API_KEY) under the shared $20 cap kept in eval/.cache/budget.json.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DEFAULT_PRICES } from '@ferrata/agent';
import { loadCatalog, type Catalog, type Engine } from '@ferrata/core';
import { fetchGold } from './gold';
import { evalRoot, goldPath, loadQuestions, type Split } from './questions';
import type { GoldEntry, Question } from './types';
import { budgetPath, CAP_USD, loadHeadline, openBudget, readBudgetFile, resultsDir, runEval, runPilot, SMALL_MODELS, type Candidate, type Method } from './run';
import { writeSummary } from './report';
import { veniceBalance, veniceKey, veniceLlm } from './llm';

const DEMO = { url: 'https://demo.neo4jlabs.com:7473', db: 'offshoreleaks', user: 'offshoreleaks', pass: 'offshoreleaks' };
const STATEMENT_TIMEOUT_MS = 60_000;
const REPEAT_N = 20;
const PILOT_N = 5;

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

const flag = (args: string[], name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const has = (args: string[], name: string) => args.includes(name);
const usd = (x: number | null | undefined) => (x == null ? 'n/a' : `$${x.toFixed(6)}`);
const loadGold = (split: Split) => JSON.parse(readFileSync(goldPath(split), 'utf8')) as GoldEntry[];
const listPrice = (model: string) => {
  const p = DEFAULT_PRICES[model];
  return p ? p.in + p.out : Infinity;
};

async function openStore(store: string, readOnly: boolean): Promise<{ engine: Engine; catalog: Catalog }> {
  process.env.RELATE_TELEMETRY = '0';
  const { openNative } = await import('@ferrata/engine-native');
  const t0 = performance.now();
  const engine = openNative(store, { readOnly, timeoutMs: STATEMENT_TIMEOUT_MS });
  console.log(`opened ${store} ${readOnly ? 'read-only' : 'writable'} in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
  const catalog = await loadCatalog(engine);
  if (!catalog) throw new Error(`${store} has no catalog; build the store first`);
  return { engine, catalog };
}

async function balance(key: string, phase: string, command: string): Promise<number | null> {
  const b = await veniceBalance(key);
  const file = join(evalRoot, '.cache', 'balance-log.jsonl');
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), command, phase, usd: b }) + '\n');
  console.log(`Venice balance ${phase}: ${usd(b)}`);
  return b;
}

const progress = (c: Candidate, i: number, n: number) =>
  console.log(
    `[${i + 1}/${n}] ${c.qid} ${c.method} ${c.model}${c.outcome ? ` ${c.outcome}` : ''} ${c.correct ? 'CORRECT' : (c.reason ?? '-')}` +
      ` calls=${c.calls} tok=${c.tokensIn}/${c.tokensOut} ${usd(c.usd)} ${c.ms} ms viol=${c.violations.length}${c.error ? ` err=${c.error.slice(0, 120)}` : ''}`,
  );

function pick(qs: Question[], args: string[]): Question[] {
  const ids = flag(args, '--ids');
  if (ids) {
    const want = new Set(ids.split(','));
    qs = qs.filter((q) => want.has(q.id));
  }
  const limit = flag(args, '--limit');
  return limit ? qs.slice(0, Number(limit)) : qs;
}

async function pilot(args: string[]): Promise<number> {
  const key = veniceKey();
  const before = await balance(key, 'before', 'pilot');
  const budget = openBudget(budgetPath(), CAP_USD);
  console.log(`shared budget: ${usd(readBudgetFile(budgetPath()).spentUsd)} of $${CAP_USD} spent`);
  const head = loadHeadline('test');
  const questions = loadQuestions('test').filter((q) => head.has(q.id)).slice(0, PILOT_N);
  const { engine, catalog } = await openStore(resolve(flag(args, '--store') ?? join(evalRoot, '..', 'stores', 'offshoreleaks')), true);
  const { pilot: rows, choice } = await runPilot({
    questions, gold: loadGold('test'), engine, catalog, budget, models: SMALL_MODELS, listPrice, resume: !has(args, '--fresh'),
    llmFor: (model) => veniceLlm({ model, apiKey: key, toolChoice: 'required' }),
    onCandidate: progress,
  });
  for (const r of rows) console.log(`${r.model}: answered ${r.answered}/${r.questions}, correct ${r.correct}, calls ${r.calls}, ${usd(r.usd)}, ${(r.ms / 1000).toFixed(1)} s`);
  console.log(`model choice: ${choice.model} -> ${join(resultsDir(), 'model-choice.json')}`);
  const after = await balance(key, 'after', 'pilot');
  console.log(`this process spent ${usd(budget.spent())}; Venice delta ${before != null && after != null ? usd(before - after) : 'n/a'}`);
  await engine.close();
  return 0;
}

function chosenModel(): string {
  const f = join(resultsDir(), 'model-choice.json');
  if (!existsSync(f)) throw new Error('no eval/results/model-choice.json: run the pilot first, or pass --model');
  return (JSON.parse(readFileSync(f, 'utf8')) as { model: string }).model;
}

async function run(args: string[]): Promise<number> {
  const tier = flag(args, '--tier') ?? 'small';
  const method = flag(args, '--method') as Method | undefined;
  if (tier !== 'small') throw new Error('only --tier small runs here; the strong tier has its own runner');
  if (!method || !['T1', 'T2', 'F', 'FR'].includes(method)) throw new Error('--method is one of T1, T2, F, FR');
  const record = has(args, '--record');
  if (record && !(method === 'F' || method === 'FR')) throw new Error('--record applies to F and FR');
  const repeat = has(args, '--repeat');
  const model = flag(args, '--model') ?? chosenModel();
  const key = veniceKey();
  const before = await balance(key, 'before', `run ${method}`);
  const budget = openBudget(budgetPath(), CAP_USD);
  console.log(`model ${model}; shared budget: ${usd(readBudgetFile(budgetPath()).spentUsd)} of $${CAP_USD} spent`);
  const writable = record || method === 'FR';
  const { engine, catalog } = await openStore(resolve(flag(args, '--store') ?? join(evalRoot, '..', 'stores', 'offshoreleaks')), !writable);
  const llm = veniceLlm({ model, apiKey: key, toolChoice: method === 'F' || method === 'FR' ? 'required' : 'auto' });
  const common = { tier: 'small' as const, method, engine, catalog, llm, budget, resume: !has(args, '--fresh'), onCandidate: progress };
  let stopped = false;
  if (method === 'FR' && !repeat) {
    // Routes are learned on the train sample only: a walk is a win when it scores correct against the train gold.
    const train = await runEval({
      ...common, questions: pick(loadQuestions('train-sample'), args), gold: loadGold('train-sample'),
      out: join(resultsDir(), 'small-FR-train.jsonl'), record: true, learn: true,
    });
    stopped = train.some((c) => c.error === 'budget');
    console.log(`FR train pass: ${train.filter((c) => c.win).length} wins of ${train.length}`);
  }
  if (!stopped) {
    const test = loadQuestions('test');
    const cands = await runEval({
      ...common, questions: repeat ? test.slice(0, REPEAT_N) : pick(test, args), gold: loadGold('test'),
      out: join(resultsDir(), `small-${method}${repeat ? '-repeat' : ''}.jsonl`), record: record && !repeat,
    });
    stopped = cands.some((c) => c.error === 'budget');
    console.log(`${method}: correct ${cands.filter((c) => c.correct).length}/${cands.length}, spent ${usd(cands.reduce((s, c) => s + c.usd, 0))}`);
  }
  if (stopped) console.log(`STOPPED at the $${CAP_USD} cap`);
  const after = await balance(key, 'after', `run ${method}`);
  console.log(`this process spent ${usd(budget.spent())}; shared total ${usd(budget.totalSpent())}; Venice delta ${before != null && after != null ? usd(before - after) : 'n/a'}`);
  await engine.close();
  return stopped ? 3 : 0;
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case 'fetch-gold': {
      const which = flag(rest, '--split') ?? 'all';
      const splits: Split[] = which === 'all' ? ['test', 'train-sample'] : which === 'test' || which === 'train-sample' ? [which] : [];
      if (!splits.length) {
        console.error(`unknown split: ${which}`);
        return 2;
      }
      for (const s of splits) await fetchSplit(s);
      return 0;
    }
    case 'pilot':
      return pilot(rest);
    case 'run':
      return run(rest);
    case 'report':
      await writeSummary(resultsDir());
      console.log(`-> ${join(resultsDir(), 'summary.json')}`);
      return 0;
    case 'balance':
      await balance(veniceKey(), 'now', 'balance');
      console.log(`shared budget: ${usd(readBudgetFile(budgetPath()).spentUsd)} of $${CAP_USD} spent`);
      return 0;
    default:
      console.error('usage: cli fetch-gold [--split test|train-sample|all] | pilot | run --tier small --method T1|T2|F|FR [--record] | report | balance');
      return 2;
  }
}

try {
  process.exit(await main(process.argv.slice(2)));
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
}
