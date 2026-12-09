#!/usr/bin/env node
// The eval's CLI: `ferrata eval <command>` runs this file under tsx. Directly, from the repo root:
//   npx tsx --tsconfig eval/tsconfig.json eval/src/cli.ts <command>
//   fetch-gold [--split test|train-sample|all] [--out <dir>] [--force]
//   pilot [--store <dir>] [--fresh] [--out <dir>] [--force]
//   run --tier small --method T1|T2|F|FR [--model <id>] [--record] [--store <dir>] [--fresh] [--repeat] [--limit <n>] [--ids a,b]
//       [--run-tag <t>]  walks get runId eval-small-<method>-<t>.<qid>; output defaults to small-<method>.<t>.jsonl;
//                        letters, digits, - _ only; a file pinned in scripts/facts.json is never written
//       [--out <file>]   a scratch re-run: write there, not over the committed eval/results run
//   run --tier strong --method T1|T2|F [--store <dir>] [--record] [--fresh] [--limit <n>] [--ids a,b] [--out <file>]
//       [--concurrency 3] [--cwd <dir>] [--claude <bin>] [--relate <bin>] [--run-tag <t>] (F: walks get runId eval-strong-F-<t>.<qid>)
//       Claude Code headless (claude -p, model sonnet, the logged-in subscription): see eval/src/strong.ts.
//   tune --iter <n> [--method F,T1] [--out <dir>] [--force]   (ruling R3: the fixed 30-question train subset only)
// fetch-gold, pilot and tune never replace committed evidence (eval/gold, the pilot, the tuning log) unless given
// --force; --out <dir> writes elsewhere.
//   report
//   balance
// The small tier calls Venice (VENICE_API_KEY) under the shared $20 cap kept in eval/.cache/budget.json.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { cursorTools, DEFAULT_PRICES, SYSTEM_PROMPT } from '@ferrata/agent';
import { loadCatalog, type Catalog, type Engine } from '@ferrata/core';
import { checkEvalArgs, UsageError } from './args';
import { fetchGold } from './gold';
import { evalRoot, goldPath, loadQuestions, TUNE_SEED, TUNE_SIZE, tuningSubset, type Split } from './questions';
import { loadT1Prompt } from './methods/t1';
import type { GoldEntry, Question } from './types';
import { budgetPath, CAP_USD, loadHeadline, openBudget, readBudgetFile, resultsDir, runEval, runOutputs, runPilot, assertNotPinned, validRunTag, SMALL_MODELS, type Candidate, type Method } from './run';
import { writeSummary } from './report';
import { veniceBalance, veniceKey, veniceLlm } from './llm';
import { claudeVersionOf, MIN_FREE_RAM, rawPathFor, runStrong, spawnClaude, startFerrataArm, startRelateArm, STRONG_METHODS, strongCwd, waitForRam, type StrongMethod } from './strong';

const DEMO = { url: 'https://demo.neo4jlabs.com:7473', db: 'offshoreleaks', user: 'offshoreleaks', pass: 'offshoreleaks' };
const STATEMENT_TIMEOUT_MS = 60_000;
const REPEAT_N = 20;
const PILOT_N = 5;

/**
 * Committed evidence is never replaced by accident: when one of `files` exists, the command needs --force (or
 * --out <dir>, which the caller turns into other files).
 */
function guardEvidence(args: string[], files: string[], what: string): void {
  if (has(args, '--force')) return;
  const there = files.filter((f) => existsSync(f)).map((f) => relative(process.cwd(), f) || f);
  if (there.length) throw new UsageError(`${there.join(', ')}: committed ${what}; pass --out <dir> to write elsewhere, or --force to replace it`);
}

async function fetchSplit(split: Split, file: string): Promise<void> {
  const qs = loadQuestions(split);
  const gold = await fetchGold(qs, {
    ...DEMO,
    timeoutMs: 60000,
    onEntry: (e, done, total) => console.log(`[${split} ${done}/${total}] ${e.id} ${e.status} ${e.ms} ms${e.error ? ` (${e.error.slice(0, 80)})` : ''}`),
  });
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
/** `--run-tag <t>`: absent is fine; present without a valid value (or last on the line) is an error. */
const tagArg = (args: string[]): string | undefined => {
  if (!has(args, '--run-tag')) return undefined;
  try {
    return validRunTag(flag(args, '--run-tag') ?? '');
  } catch (e) {
    throw new UsageError(e instanceof Error ? e.message : String(e));
  }
};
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
  const n = limitArg(args);
  return n === undefined ? qs : qs.slice(0, n);
}

/** `--limit <n>`: a whole number >= 1, checked before anything is spent or opened. */
function limitArg(args: string[]): number | undefined {
  const limit = flag(args, '--limit');
  if (limit === undefined) return undefined;
  if (!/^\d+$/.test(limit.trim()) || Number(limit) < 1) throw new UsageError(`--limit is a whole number >= 1 (got ${JSON.stringify(limit)})`);
  return Number(limit);
}

async function pilot(args: string[]): Promise<number> {
  const dir = flag(args, '--out') ? resolve(flag(args, '--out')!) : resultsDir();
  guardEvidence(args, [join(dir, 'pilot.json'), join(dir, 'model-choice.json')], 'pilot evidence');
  const key = veniceKey();
  const before = await balance(key, 'before', 'pilot');
  const budget = openBudget(budgetPath(), CAP_USD);
  console.log(`shared budget: ${usd(readBudgetFile(budgetPath()).spentUsd)} of $${CAP_USD} spent`);
  const head = loadHeadline('test');
  const questions = loadQuestions('test').filter((q) => head.has(q.id)).slice(0, PILOT_N);
  const { engine, catalog } = await openStore(resolve(flag(args, '--store') ?? join(evalRoot, '..', 'stores', 'offshoreleaks')), true);
  const { pilot: rows, choice } = await runPilot({
    dir, questions, gold: loadGold('test'), engine, catalog, budget, models: SMALL_MODELS, listPrice, resume: !has(args, '--fresh'),
    llmFor: (model) => veniceLlm({ model, apiKey: key, toolChoice: 'required' }),
    onCandidate: progress,
  });
  for (const r of rows) console.log(`${r.model}: answered ${r.answered}/${r.questions}, correct ${r.correct}, calls ${r.calls}, ${usd(r.usd)}, ${(r.ms / 1000).toFixed(1)} s`);
  console.log(`model choice: ${choice.model} -> ${join(dir, 'model-choice.json')}`);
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
  if (tier === 'strong') return runStrongCmd(args);
  if (tier !== 'small') throw new UsageError('--tier is small or strong');
  if (!method || !['T1', 'T2', 'F', 'FR'].includes(method)) throw new UsageError('--method is one of T1, T2, F, FR');
  const record = has(args, '--record');
  if (record && !(method === 'F' || method === 'FR')) throw new UsageError('--record applies to F and FR');
  const repeat = has(args, '--repeat');
  limitArg(args);
  const runTag = tagArg(args);
  const outs = runOutputs(method, repeat, flag(args, '--out'), runTag);
  assertNotPinned(method === 'FR' && !repeat ? [outs.test, outs.train] : [outs.test]);
  mkdirSync(dirname(outs.test), { recursive: true });
  console.log(`writing ${outs.test}${method === 'FR' && !repeat ? ` (train pass: ${outs.train})` : ''}`);
  const model = flag(args, '--model') ?? chosenModel();
  const key = veniceKey();
  const before = await balance(key, 'before', `run ${method}`);
  const budget = openBudget(budgetPath(), CAP_USD);
  console.log(`model ${model}; shared budget: ${usd(readBudgetFile(budgetPath()).spentUsd)} of $${CAP_USD} spent`);
  const writable = record || method === 'FR';
  const { engine, catalog } = await openStore(resolve(flag(args, '--store') ?? join(evalRoot, '..', 'stores', 'offshoreleaks')), !writable);
  const llm = veniceLlm({ model, apiKey: key, toolChoice: method === 'F' || method === 'FR' ? 'required' : 'auto' });
  const common = { tier: 'small' as const, method, ...(runTag ? { runTag } : {}), engine, catalog, llm, budget, resume: !has(args, '--fresh'), onCandidate: progress };
  let stopped = false;
  if (method === 'FR' && !repeat) {
    // Routes are learned on the train sample only: a walk is a win when it scores correct against the train gold.
    const train = await runEval({
      ...common, questions: pick(loadQuestions('train-sample'), args), gold: loadGold('train-sample'),
      out: outs.train, record: true, learn: true,
    });
    stopped = train.some((c) => c.error === 'budget');
    console.log(`FR train pass: ${train.filter((c) => c.win).length} wins of ${train.length}`);
  }
  if (!stopped) {
    const test = loadQuestions('test');
    const cands = await runEval({
      ...common, questions: repeat ? headlineFirst(test, REPEAT_N) : pick(test, args), gold: loadGold('test'),
      out: outs.test, record: record && !repeat,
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

/** The strong tier: Claude Code headless per question, then one store open to score (eval/src/strong.ts). */
async function runStrongCmd(args: string[]): Promise<number> {
  const method = flag(args, '--method') as StrongMethod | undefined;
  if (!method || !STRONG_METHODS.includes(method)) throw new UsageError('--tier strong runs --method T1, T2 or F');
  const record = has(args, '--record');
  if (record && method !== 'F') throw new UsageError('--record applies to F');
  const runTag = tagArg(args);
  if (runTag !== undefined && method !== 'F') throw new UsageError('--run-tag applies to F');
  limitArg(args);
  const store = resolve(flag(args, '--store') ?? join(evalRoot, '..', 'stores', 'offshoreleaks'));
  const out = flag(args, '--out') ? resolve(flag(args, '--out')!) : join(resultsDir(), `strong-${method}.jsonl`);
  // The strong tier's output file does not follow --run-tag: another file is --out's.
  assertNotPinned([out], undefined, 'pass --out <file> to write another file');
  const cwd = strongCwd(flag(args, '--cwd') ?? join(tmpdir(), 'ferrata-strong-cwd'), method);
  const concurrency = Number(flag(args, '--concurrency') ?? 3);
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new UsageError('--concurrency is a whole number >= 1');
  const relateBin = resolve(flag(args, '--relate') ?? join(evalRoot, '..', '.tools', process.platform === 'win32' ? 'relate.exe' : 'relate'));
  const questions = pick(loadQuestions('test'), args);
  const log = (m: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`);
  const ram = () => waitForRam(MIN_FREE_RAM, { log });
  const claudeBin = flag(args, '--claude') ?? 'claude';
  const claudeVersion = claudeVersionOf(claudeBin);
  console.log(`strong ${method}: ${questions.length} questions, concurrency ${concurrency}, store ${store}, ${claudeBin} ${claudeVersion}`);
  console.log(`writing ${out} (generation: ${rawPathFor(out)}); claude -p runs in ${cwd}`);

  const r = await runStrong({
    method, questions, gold: loadGold('test'), concurrency, out, resume: !has(args, '--fresh'), cwd,
    claude: spawnClaude(claudeBin),
    claudeVersion,
    startArm:
      method === 'T2' ? async () => (await ram(), startRelateArm({ store, relateBin, log }))
      : method === 'F' ? async () => (await ram(), startFerrataArm({ store, record, runTag, log }))
      : undefined,
    openScorer: async () => {
      await ram();
      const { engine, catalog } = await openStore(store, true);
      return { engine, catalog, close: () => engine.close() };
    },
    log,
    onRaw: (x, done, total) =>
      log(`gen [${done}/${total}] ${x.qid} turns=${x.calls}${x.toolCalls !== undefined ? ` tools=${x.toolCalls}` : ''}${x.outcome ? ` ${x.outcome}` : ''} tok=${x.tokensIn}/${x.tokensOut} ${(x.ms / 1000).toFixed(1)} s${x.cypher ? '' : ' NO-QUERY'}${x.error ? ` err=${x.error.slice(0, 100)}` : ''}${x.stop ? ` stop=${x.stop}` : ''}`),
    onCandidate: progress,
  });
  const head = loadHeadline('test');
  const tally = (cs: Candidate[]) => `${cs.filter((c) => c.correct).length}/${cs.filter((c) => c.reason !== 'unverifiable').length}`;
  console.log(`strong ${method}: ${r.length}/${questions.length} scored; correct ${tally(r)} (headline ${tally(r.filter((c) => head.has(c.qid)))})`);
  if (r.stopped) console.log(`STOPPED (${r.stopped}); rerun the same command to resume`);
  return r.stopped ? 3 : 0;
}

/** The variance repeat runs the first N headline questions. */
function headlineFirst(test: Question[], n: number): Question[] {
  const head = loadHeadline('test');
  return test.filter((q) => head.has(q.id)).slice(0, n);
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16);

/** Ruling R3: run F (and T1 once) on the fixed 30-question train subset; never touches test questions. */
async function tune(args: string[]): Promise<number> {
  const iter = flag(args, '--iter');
  if (!iter) throw new UsageError('--iter <n> is required');
  const methods = (flag(args, '--method') ?? 'F').split(',') as Method[];
  if (!methods.every((m) => m === 'F' || m === 'T1')) throw new UsageError('tune runs F and/or T1');
  const dir = flag(args, '--out') ? resolve(flag(args, '--out')!) : join(resultsDir(), 'tuning');
  guardEvidence(args, [join(dir, 'iterations.jsonl'), ...methods.map((m) => join(dir, `${m}-iter${iter}.jsonl`))], 'tuning evidence');
  const model = flag(args, '--model') ?? chosenModel();
  const key = veniceKey();
  const before = await balance(key, 'before', `tune ${iter}`);
  const budget = openBudget(budgetPath(), CAP_USD);
  const gold = loadGold('train-sample');
  const questions = tuningSubset(loadQuestions('train-sample'), new Set(gold.filter((g) => g.status === 'ok').map((g) => g.id)));
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'subset.json'),
    JSON.stringify({ rule: 'train-sample questions with gold status ok, sorted by id, seededSample(n, seed) (mulberry32 Fisher-Yates)', seed: TUNE_SEED, size: TUNE_SIZE, ids: questions.map((q) => q.id) }, null, 1) + '\n',
  );
  const { engine, catalog } = await openStore(resolve(flag(args, '--store') ?? join(evalRoot, '..', 'stores', 'offshoreleaks')), true);
  for (const method of methods) {
    const llm = veniceLlm({ model, apiKey: key, toolChoice: method === 'F' ? 'required' : 'auto' });
    const cands = await runEval({
      tier: 'small', method, questions, gold, engine, catalog, llm, budget, record: false, resume: !has(args, '--fresh'),
      out: join(dir, `${method}-iter${iter}.jsonl`), onCandidate: progress,
    });
    const scored = cands.filter((c) => c.reason !== 'unverifiable' && c.error !== 'budget');
    const row = {
      at: new Date().toISOString(), iter: Number(iter), method, model, questions: cands.length, scored: scored.length,
      correct: scored.filter((c) => c.correct).length, accuracy: scored.length ? scored.filter((c) => c.correct).length / scored.length : null,
      answered: cands.filter((c) => c.cypher).length, usd: cands.reduce((s, c) => s + c.usd, 0),
      promptSha: method === 'F' ? sha(SYSTEM_PROMPT + JSON.stringify(cursorTools({ routes: false }))) : sha(loadT1Prompt()),
    };
    appendFileSync(join(dir, 'iterations.jsonl'), JSON.stringify(row) + '\n');
    console.log(`TUNE iter ${iter} ${method}: train accuracy ${row.correct}/${row.scored}, produced ${row.answered}/${row.questions}, ${usd(row.usd)}`);
  }
  const after = await balance(key, 'after', `tune ${iter}`);
  console.log(`this process spent ${usd(budget.spent())}; Venice delta ${before != null && after != null ? usd(before - after) : 'n/a'}`);
  await engine.close();
  return 0;
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  const bad = cmd ? checkEvalArgs(cmd, rest) : null;
  if (bad) {
    console.error(bad);
    return 2;
  }
  switch (cmd) {
    case 'fetch-gold': {
      const which = flag(rest, '--split') ?? 'all';
      const splits: Split[] = which === 'all' ? ['test', 'train-sample'] : which === 'test' || which === 'train-sample' ? [which] : [];
      if (!splits.length) {
        console.error(`unknown split: ${which}`);
        return 2;
      }
      const out = flag(rest, '--out');
      const files = splits.map((s) => (out ? join(resolve(out), basename(goldPath(s))) : goldPath(s)));
      guardEvidence(rest, files, 'gold');
      for (const [i, s] of splits.entries()) await fetchSplit(s, files[i]!);
      return 0;
    }
    case 'pilot':
      return pilot(rest);
    case 'run':
      return run(rest);
    case 'tune':
      return tune(rest);
    case 'report':
      await writeSummary(resultsDir());
      console.log(`-> ${join(resultsDir(), 'summary.json')}`);
      return 0;
    case 'balance':
      await balance(veniceKey(), 'now', 'balance');
      console.log(`shared budget: ${usd(readBudgetFile(budgetPath()).spentUsd)} of $${CAP_USD} spent`);
      return 0;
    default:
      console.error('usage: cli fetch-gold [--split test|train-sample|all] | pilot | run --tier small --method T1|T2|F|FR [--record] | run --tier strong --method T1|T2|F [--record] | tune --iter <n> | report | balance');
      return 2;
  }
}

try {
  process.exit(await main(process.argv.slice(2)));
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(e instanceof UsageError ? 2 : 1);
}
