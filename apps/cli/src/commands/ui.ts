import { existsSync } from 'node:fs';
import { err, isSlice, resolveStore, UsageError } from './common';

export interface UiCmdOptions {
  store?: string;
  port?: string;
  record?: boolean;
}

/** `ferrata ui`: the web app and the local engine on 127.0.0.1. */
export async function ui(o: UiCmdOptions): Promise<number> {
  let startUi: typeof import('../ui/server').startUi;
  try {
    ({ startUi } = await import('../ui/server'));
  } catch (e) {
    err(`ferrata ui is not available in this build (${e instanceof Error ? e.message.split('\n')[0] : String(e)})`);
    return 2;
  }
  const port = o.port === undefined ? 7400 : Number(o.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError(`--port needs a port number (0-65535), got "${o.port}"`);
  process.env.RELATE_TELEMETRY = '0';
  const path = resolveStore(o.store);
  if (!existsSync(path)) throw new UsageError(`no store at ${path}; run \`npm run setup\` and pull it, or pass --store <dir> (e.g. --store stores/offshoreleaks-slice)`);
  if (!isSlice(path)) err('opening store… (≈30 s, ≈8.3 GB RAM at peak; use --store stores/offshoreleaks-slice on smaller machines)');
  const t0 = performance.now();
  const server = await startUi({ store: path, port, record: !!o.record });
  const { banner, rels, record } = server.meta;
  console.log(`ferrata ui: ${server.url}/app/  (workbench; ${banner}, ${rels} relationships${record ? ', recording' : ''}; ready in ${((performance.now() - t0) / 1000).toFixed(1)} s)`);
  console.log(`token: ${server.token}`);
  await new Promise<void>((resolve) => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
  await server.close();
  return 0;
}
