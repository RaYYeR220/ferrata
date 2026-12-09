#!/usr/bin/env node
// Cuts the browser seed slice out of the full store: apps/web/public/seed/ (gzipped JSON for Relate WASM) and
// stores/offshoreleaks-slice/ (the same slice as a directory store). Exits 1 when a cap is broken.
// Opens the full store read-only exactly once. Temporary runner until the CLI grows `ferrata seed`.
//
//   node scripts/seed.mjs [--store stores/offshoreleaks] [--out apps/web/public/seed] [--slice stores/offshoreleaks-slice] [--top 300]
//        [--walks-run eval-strong-F-v2 --walks-correct eval/results/strong-F.v2.jsonl [--walks-questions eval/questions/offshoreleaks-test.json] [--walks-max 6] [--walks-max-steps 6]]
//        [--walk-ids id,id] [--story-walk]
//
// Replays: by default the whole ledger goes in. --walks-run picks that run's correct, short, clean walks that hop
// (see pickWalks); --walk-ids adds explicit walk ids; with either, only those walks go in. --walks-questions gives
// a picked walk its question as goal (the MCP walker's ledger kept '(unspecified)'). --story-walk records the
// canonical story walk (Mossack Fonseca Panama's shelf companies and their officers) into the slice's ledger.
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { tsImport } from 'tsx/esm/api';

process.env.RELATE_TELEMETRY = '0';
const { values } = parseArgs({
  options: {
    store: { type: 'string' },
    out: { type: 'string' },
    slice: { type: 'string' },
    top: { type: 'string' },
    'walks-run': { type: 'string' },
    'walks-correct': { type: 'string' },
    'walks-questions': { type: 'string' },
    'walks-max': { type: 'string' },
    'walks-max-steps': { type: 'string' },
    'walk-ids': { type: 'string' },
    'story-walk': { type: 'boolean' },
  },
});
const { exportSeed, SeedCapError, SeedStoryError } = await tsImport('../apps/cli/src/commands/seed.ts', {
  parentURL: import.meta.url,
  tsconfig: fileURLToPath(new URL('../tsconfig.base.json', import.meta.url)),
});

try {
  const walkIds = values['walk-ids'] ? values['walk-ids'].split(',').filter(Boolean) : undefined;
  let pick;
  if (values['walks-run']) {
    if (!values['walks-correct']) throw new Error('--walks-run needs --walks-correct <results jsonl>');
    pick = { runId: values['walks-run'], correctFile: values['walks-correct'], ...(values['walks-questions'] ? { questionsFile: values['walks-questions'] } : {}), max: Number(values['walks-max'] ?? 6), maxSteps: Number(values['walks-max-steps'] ?? 6) };
  }
  const r = await exportSeed({
    store: values.store,
    out: values.out,
    sliceStore: values.slice,
    top: values.top === undefined ? undefined : Number(values.top),
    ...(walkIds ? { walkIds } : {}),
    ...(pick ? { pick } : {}),
    ...(values['story-walk'] ? { recordStory: true } : {}),
  });
  console.log(JSON.stringify(r, null, 2));
} catch (e) {
  const known = e instanceof SeedCapError ? `cap exceeded: ${e.message}` : e instanceof SeedStoryError ? `story check failed: ${e.message}` : null;
  console.error(`seed: ${known ?? (e instanceof Error ? e.stack : e)}`);
  process.exit(1);
}
