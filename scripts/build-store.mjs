#!/usr/bin/env node
// Prepares a pulled Relate store for Ferrata: fulltext + range indexes, the catalog, the walk-ledger schema.
// Opens the store writable exactly once (a full open is ~30 s and several GB) and checkpoints on close.
// Temporary runner until the CLI grows `ferrata build`. Needs the packages built: `npm run build`.
//
//   node scripts/build-store.mjs stores/offshoreleaks
//   node scripts/clean-store.mjs stores/offshoreleaks
process.env.RELATE_TELEMETRY = '0';

const store = process.argv[2];
if (!store) {
  console.error('usage: node scripts/build-store.mjs <store-dir>');
  process.exit(2);
}

let core, native;
try {
  core = await import('@ferrata/core');
  native = await import('@ferrata/engine-native');
} catch (e) {
  console.error(`build-store: cannot load the Ferrata packages (${e instanceof Error ? e.message : e}); run \`npm run build\` first`);
  process.exit(1);
}

const t = performance.now();
const secs = (t0) => `${((performance.now() - t0) / 1000).toFixed(1)} s`;
const rss = () => `${(process.memoryUsage().rss / 1e9).toFixed(1)} GB RSS`;

let engine;
try {
  // Catalog queries scan whole labels; the per-statement bound is generous but finite.
  engine = native.openNative(store, { readOnly: false, timeoutMs: 30 * 60 * 1000 });
} catch (e) {
  console.error(`build-store: ${e instanceof core.StoreLockedError ? e.message : e instanceof Error ? e.stack : e}`);
  process.exit(1);
}
await engine.query('RETURN 1');
console.log(`build-store: opened ${store} writable in ${secs(t)} (${rss()})`);

try {
  const t1 = performance.now();
  const { catalog, ddl } = await core.buildStore(engine);
  console.log(`build-store: built in ${secs(t1)} (${rss()})`);
  for (const stmt of ddl) console.log(`  ${stmt}`);
  const nodes = catalog.labels.reduce((s, l) => s + l.count, 0);
  const rels = catalog.relTypes.reduce((s, r) => s + r.count, 0);
  console.log(`  catalog: ${nodes} nodes in ${catalog.labels.length} labels, ${rels} rels in ${new Set(catalog.relTypes.map((r) => r.type)).size} types, ${catalog.props.length} props`);
  for (const l of catalog.labels) console.log(`    ${l.name} ${l.count}`);
} catch (e) {
  console.error(`build-store: FAILED: ${e instanceof Error ? e.stack : e}`);
  process.exitCode = 1; // still checkpoint below: every build step is idempotent, a rerun finishes the job
} finally {
  const t2 = performance.now();
  await engine.close(); // checkpoints the writer
  console.log(`build-store: checkpointed in ${secs(t2)}; total ${secs(t)}`);
}
