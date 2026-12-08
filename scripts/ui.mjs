#!/usr/bin/env node
// Serves the web app and the local engine (`POST /query`, `GET /meta`, `/ledger/*` with --record) on 127.0.0.1.
// Opens the store once, read-only unless --record. Temporary runner until the CLI grows `ferrata ui`.
//
//   node scripts/ui.mjs [--store stores/offshoreleaks] [--port 4747] [--record]
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { tsImport } from 'tsx/esm/api';

process.env.RELATE_TELEMETRY = '0';
const { values } = parseArgs({
  options: { store: { type: 'string' }, port: { type: 'string' }, record: { type: 'boolean' } },
});
const { startUi } = await tsImport('../apps/cli/src/ui/server.ts', {
  parentURL: import.meta.url,
  tsconfig: fileURLToPath(new URL('../tsconfig.base.json', import.meta.url)),
});

const t0 = performance.now();
let ui;
try {
  ui = await startUi({ store: values.store, port: values.port === undefined ? undefined : Number(values.port), record: values.record });
} catch (e) {
  console.error(`ui: ${e instanceof Error ? e.message : e}`);
  process.exit(1);
}
const { banner, rels, record } = ui.meta;
console.log(`ferrata ui: ${ui.url}  (${banner}, ${rels} relationships${record ? ', recording' : ''}; ready in ${((performance.now() - t0) / 1000).toFixed(1)} s)`);
// The page it serves carries the token; other clients send it as the x-ferrata-token header on /query and /ledger/*.
console.log(`token: ${ui.token}`);
const stop = async () => {
  await ui.close();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
