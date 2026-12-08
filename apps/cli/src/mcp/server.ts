import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, isInitializeRequest, ListResourcesRequestSchema, ListToolsRequestSchema, ReadResourceRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { Catalog, Engine } from '@ferrata/core';
import { toolDefs, WalkSession } from './session';

export interface McpOptions {
  engine: Engine;
  catalog: Catalog;
  transport: 'stdio' | { http: number };
  record: boolean;
  /** Tags the stdio session (HTTP sessions use ?run=<id>). */
  runId?: string;
  log?: (msg: string) => void;
}

const CATALOG_URI = 'ferrata://catalog';
const TOOL_NAMES = new Set(toolDefs().map((t) => t.name));
const stderr = (m: string) => process.stderr.write(`ferrata: ${m}\n`);

/** Markdown summary of what is in the store. */
export function catalogMarkdown(c: Catalog): string {
  const lines = ['# Ferrata catalog', '', '## Labels', ...c.labels.map((l) => `- ${l.name}: ${l.count}`), '', '## Relationship types'];
  for (const r of c.relTypes) lines.push(`- ${r.type}: ${r.from} -> ${r.to} (${r.count})`);
  const byOwner = new Map<string, string[]>();
  for (const p of c.props) {
    const k = `${p.ownerKind === 'rel' ? 'relationship' : 'node'} ${p.owner}`;
    const top = p.kind === 'enum' ? ` [${p.top.slice(0, 5).map((t) => String(t.value)).join(', ')}]` : '';
    (byOwner.get(k) ?? byOwner.set(k, []).get(k)!).push(`${p.key} (${p.kind}${top})`);
  }
  lines.push('', '## Properties');
  for (const [k, v] of byOwner) lines.push(`- ${k}: ${v.join(', ')}`);
  return lines.join('\n');
}

/** An MCP server bound to one walk session. */
export function createMcpServer(session: WalkSession, catalog?: Catalog): Server {
  const server = new Server({ name: 'ferrata', version: '0.1.0' }, { capabilities: { tools: {}, resources: {} } });
  const defs = toolDefs();
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: defs }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const { name, arguments: args } = req.params;
    if (!TOOL_NAMES.has(name)) return { isError: true, content: [{ type: 'text', text: `unknown tool: ${name}` }] };
    try {
      const out = await session.call(name, args);
      return { content: [{ type: 'text', text: JSON.stringify(out, (_k, v) => (typeof v === 'bigint' ? Number(v) : v)) }] };
    } catch (e) {
      return { isError: true, content: [{ type: 'text', text: `${name} failed: ${e instanceof Error ? e.message : String(e)}` }] };
    }
  });
  if (catalog) {
    server.setRequestHandler(ListResourcesRequestSchema, async () => ({
      resources: [{ uri: CATALOG_URI, name: 'catalog', description: 'Labels, relationship types and properties in the store.', mimeType: 'text/markdown' }],
    }));
    server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
      if (req.params.uri !== CATALOG_URI) throw new Error(`unknown resource: ${req.params.uri}`);
      return { contents: [{ uri: CATALOG_URI, mimeType: 'text/markdown', text: catalogMarkdown(catalog) }] };
    });
  }
  return server;
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > 4_000_000) throw new Error('request too large');
    chunks.push(c as Buffer);
  }
  const s = Buffer.concat(chunks).toString('utf8');
  return s ? JSON.parse(s) : undefined;
}

const send = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body, (_k, v) => (typeof v === 'bigint' ? Number(v) : v)));
};
const rpcError = (res: ServerResponse, status: number, message: string) =>
  send(res, status, { jsonrpc: '2.0', error: { code: -32000, message }, id: null });

export async function startMcp(o: McpOptions): Promise<{ close(): Promise<void>; url?: string; port?: number }> {
  const log = o.log ?? stderr;
  const transport = o.transport;
  await WalkSession.prepare(o.engine, o.record);
  const mk = (runId?: string) => new WalkSession({ engine: o.engine, catalog: o.catalog, record: o.record, runId, log });

  if (transport === 'stdio') {
    const session = mk(o.runId ?? process.env.FERRATA_RUN);
    const server = createMcpServer(session, o.catalog);
    await server.connect(new StdioServerTransport());
    return { close: () => server.close() };
  }

  const live = new Map<string, { transport: StreamableHTTPServerTransport; server: Server }>();
  const runs = new Map<string, WalkSession>();

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const run = /^\/runs\/([^/]+)$/.exec(url.pathname);
    if (run && req.method === 'GET') {
      const s = runs.get(decodeURIComponent(run[1]!));
      if (!s) return send(res, 404, { error: 'unknown run' });
      return send(res, 200, { state: s.state(), ...(s.answer ? { answer: s.answer } : {}) });
    }
    if (url.pathname !== '/mcp') return send(res, 404, { error: 'not found' });

    const sid = req.headers['mcp-session-id'];
    const existing = typeof sid === 'string' ? live.get(sid) : undefined;
    if (req.method === 'POST') {
      const body = await readBody(req);
      if (existing) return existing.transport.handleRequest(req, res, body);
      if (sid || !isInitializeRequest(body)) return rpcError(res, 400, sid ? 'unknown session' : 'no session id; send initialize first');
      const session = mk(url.searchParams.get('run') ?? undefined);
      const server = createMcpServer(session, o.catalog);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: randomUUID,
        onsessioninitialized: (id) => {
          live.set(id, { transport, server });
          if (session.runId) runs.set(session.runId, session);
        },
      });
      transport.onclose = () => {
        if (transport.sessionId) live.delete(transport.sessionId);
      };
      await server.connect(transport);
      return transport.handleRequest(req, res, body);
    }
    if (req.method === 'GET' || req.method === 'DELETE') {
      if (!existing) return rpcError(res, 400, 'unknown or missing session id');
      return existing.transport.handleRequest(req, res);
    }
    return send(res, 405, { error: 'method not allowed' });
  };

  const http: HttpServer = createServer((req, res) => {
    handle(req, res).catch((e) => {
      log(`request failed: ${e instanceof Error ? e.message : String(e)}`);
      if (!res.headersSent) rpcError(res, 500, 'internal error');
      else res.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(transport.http, '127.0.0.1', () => resolve());
  });
  const port = (http.address() as { port: number }).port;
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      await Promise.allSettled([...live.values()].map((l) => l.server.close()));
      live.clear();
      http.closeAllConnections?.();
      await new Promise<void>((r) => http.close(() => r()));
    },
  };
}
