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

// Copies left by runs that were killed before they could clean up (Playwright stops this server with a hard
// kill on Windows). Each copy is named after the process that made it; only copies whose process is gone are
// removed, never one another run is still using.
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};
for (const d of readdirSync(tmpdir())) {
  const m = /^ferrata-e2e-(\d+)-/.exec(d);
  if (m && !alive(Number(m[1]))) rmSync(join(tmpdir(), d), { recursive: true, force: true, maxRetries: 2 });
}
const store = join(mkdtempSync(join(tmpdir(), `ferrata-e2e-${process.pid}-`)), 'slice');
cpSync(join(root, 'stores', 'offshoreleaks-slice'), store, { recursive: true });

const { main } = await tsImport(pathToFileURL(join(root, 'apps', 'cli', 'src', 'cli.ts')).href, {
  parentURL: import.meta.url,
  tsconfig: join(root, 'tsconfig.base.json'),
});
const code = await main(['ui', '--store', store, '--record', '--port', port]);
rmSync(join(store, '..'), { recursive: true, force: true, maxRetries: 2 });
process.exit(code);
