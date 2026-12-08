import { startMcp } from '../mcp/server';
import { err, openStore, UsageError } from './common';

export interface McpCmdOptions {
  store?: string;
  http?: string;
  record?: boolean;
}

/** `ferrata mcp`: the MCP server (stdio or HTTP) for any MCP client; `--http <port>` serves HTTP. Runs until the transport closes. */
export async function mcp(o: McpCmdOptions): Promise<number> {
  let port: number | undefined;
  if (o.http !== undefined) {
    port = Number(o.http);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError(`--http needs a port number (0-65535), got "${o.http}"`);
  }
  const store = await openStore({ store: o.store, readOnly: !o.record, names: true });
  const done = new Promise<void>((resolve) => {
    const stop = () => resolve();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    if (port === undefined) process.stdin.once('end', stop);
  });
  try {
    const srv = await startMcp({ engine: store.engine, catalog: store.catalog, transport: port === undefined ? 'stdio' : { http: port }, record: !!o.record });
    if (port !== undefined) err(`ferrata mcp: listening on ${srv.url ?? `http://127.0.0.1:${srv.port ?? port}`}${o.record ? ' (recording)' : ''}`);
    await done;
    await srv.close();
    return 0;
  } finally {
    await store.close();
  }
}
