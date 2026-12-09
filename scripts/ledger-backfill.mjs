#!/usr/bin/env node
// Backfills the goals of the strong-tier eval walks (recorded through MCP, where `goal` is optional) from the
// question set: Walk.goal and Walk.questionId, and the goal text and embedding of their unwon Routes. Then gives
// every won Route the goal of its first winning walk (recall matches won routes by goal). Idempotent.
// Opens the store WRITABLE: no other process may have it open. Then run scripts/clean-store.mjs.
//
//   node scripts/ledger-backfill.mjs [--store stores/offshoreleaks] [--questions eval/questions/offshoreleaks-test.json] [--dry-run]
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { tsImport } from 'tsx/esm/api';

process.env.RELATE_TELEMETRY = '0';
const { values } = parseArgs({ options: { store: { type: 'string' }, questions: { type: 'string' }, 'dry-run': { type: 'boolean' } } });
const root = (p) => fileURLToPath(new URL(`../${p}`, import.meta.url));
const tsconfig = root('tsconfig.base.json');
const { backfillGoals, relabelWonRoutes } = await tsImport('../apps/cli/src/commands/backfill.ts', { parentURL: import.meta.url, tsconfig });
const { openNative } = await tsImport('../packages/engine-native/src/index.ts', { parentURL: import.meta.url, tsconfig });

const questions = JSON.parse(readFileSync(values.questions ?? root('eval/questions/offshoreleaks-test.json'), 'utf8'));
const engine = openNative(values.store ?? root('stores/offshoreleaks'), { timeoutMs: 30 * 60 * 1000 });
try {
  const r = await backfillGoals(engine, questions, { dryRun: values['dry-run'] });
  const won = await relabelWonRoutes(engine, { dryRun: values['dry-run'] });
  console.log(JSON.stringify({ ...r, wonRoutesRelabelled: won.routes }));
  if (r.missingQuestions.length) {
    console.error(`ledger-backfill: no question text for ${r.missingQuestions.join(', ')}`);
    process.exitCode = 1;
  }
} finally {
  await engine.close();
}
