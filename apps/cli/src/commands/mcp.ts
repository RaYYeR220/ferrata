import { existsSync } from 'node:fs';
import { startMcp } from '../mcp/server';
import { err, openStore, resolveStore, UsageError, type OpenedStore } from './common';

export interface McpCmdOptions {
  store?: string;
  http?: string;
  record?: boolean;
}

/**
 * `ferrata mcp`: the MCP server (stdio or HTTP) for any MCP client; `--http <port>` serves HTTP. Runs until the transport closes.
 * The transport starts first and answers the client's `initialize` and `tools/list` at once; the store opens in the
 * background (the full graph: ~30 s plus its name index), and tool calls wait for it.
 */
export async function mcp(o: McpCmdOptions): Promise<number> {
  let port: number | undefined;
  if (o.http !== undefined) {
    port = Number(o.http);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError(`--http needs a port number (0-65535), got "${o.http}"`);
  }
  const path = resolveStore(o.store);
  if (!existsSync(path)) {
    throw new UsageError(`no store at ${path}; run \`npm run setup\` and pull it, or pass --store <dir> (e.g. --store stores/offshoreleaks-slice)`);
  }
  let store: OpenedStore | undefined;
  const done = new Promise<void>((resolve) => {
    const stop = () => resolve();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    if (port === undefined) process.stdin.once('end', stop);
  });
  const srv = await startMcp({
    open: async () => (store = await openStore({ store: path, readOnly: !o.record, names: true })),
    transport: port === undefined ? 'stdio' : { http: port },
    record: !!o.record,
  });
  try {
    if (port !== undefined) err(`ferrata mcp: listening on ${srv.url ?? `http://127.0.0.1:${srv.port ?? port}`}${o.record ? ' (recording)' : ''}`);
    await done;
    await srv.close();
    return 0;
  } finally {
    await store?.close();
  }
}
