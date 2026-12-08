#!/usr/bin/env node
// Cuts the browser seed slice out of the full store: apps/web/public/seed/ (gzipped JSON for Relate WASM) and
// stores/offshoreleaks-slice/ (the same slice as a directory store). Exits 1 when a cap is broken.
// Opens the full store read-only exactly once. Temporary runner until the CLI grows `ferrata seed`.
//
//   node scripts/seed.mjs [--store stores/offshoreleaks] [--out apps/web/public/seed] [--slice stores/offshoreleaks-slice] [--top 300]
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { tsImport } from 'tsx/esm/api';

process.env.RELATE_TELEMETRY = '0';
const { values } = parseArgs({
  options: { store: { type: 'string' }, out: { type: 'string' }, slice: { type: 'string' }, top: { type: 'string' } },
});
const { exportSeed, SeedCapError, SeedStoryError } = await tsImport('../apps/cli/src/commands/seed.ts', {
  parentURL: import.meta.url,
  tsconfig: fileURLToPath(new URL('../tsconfig.base.json', import.meta.url)),
});

try {
  const r = await exportSeed({
    store: values.store,
    out: values.out,
    sliceStore: values.slice,
    top: values.top === undefined ? undefined : Number(values.top),
  });
  console.log(JSON.stringify(r, null, 2));
} catch (e) {
  const known = e instanceof SeedCapError ? `cap exceeded: ${e.message}` : e instanceof SeedStoryError ? `story check failed: ${e.message}` : null;
  console.error(`seed: ${known ?? (e instanceof Error ? e.stack : e)}`);
  process.exit(1);
}
