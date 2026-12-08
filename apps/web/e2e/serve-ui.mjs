#!/usr/bin/env node
// e2e server: `ferrata ui --record` on a throwaway copy of the committed slice store, so recorded walks never
// touch the store in git. Runs the CLI from source (tsx), so it always matches the working tree.
//   node e2e/serve-ui.mjs <port>
import { cpSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tsImport } from 'tsx/esm/api';

const port = process.argv[2] ?? '7411';
const root = fileURLToPath(new URL('../../../', import.meta.url));
process.env.RELATE_TELEMETRY = '0';

// Copies left by earlier runs that were killed before they could clean up.
for (const d of readdirSync(tmpdir())) {
  if (d.startsWith('ferrata-e2e-')) rmSync(join(tmpdir(), d), { recursive: true, force: true, maxRetries: 2 });
}
const store = join(mkdtempSync(join(tmpdir(), 'ferrata-e2e-')), 'slice');
cpSync(join(root, 'stores', 'offshoreleaks-slice'), store, { recursive: true });

const { main } = await tsImport(pathToFileURL(join(root, 'apps', 'cli', 'src', 'cli.ts')).href, {
  parentURL: import.meta.url,
  tsconfig: join(root, 'tsconfig.base.json'),
});
const code = await main(['ui', '--store', store, '--record', '--port', port]);
rmSync(join(store, '..'), { recursive: true, force: true, maxRetries: 2 });
process.exit(code);
