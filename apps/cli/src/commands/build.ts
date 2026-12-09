import { existsSync } from 'node:fs';
import { buildStore } from '@ferrata/core';
import { openNative } from '@ferrata/engine-native';
import { err, resolveStore, UsageError } from './common';

/** `ferrata build`: fulltext + range indexes, the catalog and the ledger schema. Opens the store writable once. */
export async function build(o: { store?: string }): Promise<number> {
  const path = resolveStore(o.store);
  process.env.RELATE_TELEMETRY = '0';
  if (!existsSync(path)) throw new UsageError(`no store at ${path}; pull it first (see README) or pass --store <dir>`);
  const secs = (t: number) => `${((performance.now() - t) / 1000).toFixed(1)} s`;
  const t0 = performance.now();
  err('opening store writable… (≈30 s on the full store, ≈8.3 GB RAM at peak)');
  // Catalog queries scan whole labels; the bound is generous but finite.
  const engine = openNative(path, { readOnly: false, timeoutMs: 30 * 60 * 1000 });
  try {
    await engine.query('RETURN 1');
    console.log(`opened ${path} in ${secs(t0)}`);
    const t1 = performance.now();
    const { catalog, ddl } = await buildStore(engine);
    console.log(`built in ${secs(t1)}`);
    for (const d of ddl) console.log(`  ${d}`);
    const nodes = catalog.labels.reduce((s, l) => s + l.count, 0);
    const rels = catalog.relTypes.reduce((s, r) => s + r.count, 0);
    console.log(`catalog: ${nodes} nodes in ${catalog.labels.length} labels, ${rels} rels, ${catalog.props.length} props`);
    for (const l of catalog.labels) console.log(`  ${l.name} ${l.count}`);
    return 0;
  } finally {
    await engine.close(); // checkpoints the writer
  }
}
