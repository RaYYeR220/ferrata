import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, isInitializeRequest, ListResourcesRequestSchema, ListToolsRequestSchema, ReadResourceRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { Catalog, Engine, WalkState } from '@ferrata/core';
import { mcpInstructions, toolDefs, WalkSession } from './session';

export interface OpenedStore {
  engine: Engine;
  catalog: Catalog;
}

export interface McpOptions {
  /** An open store; or leave these out and pass `open`. */
  engine?: Engine;
  catalog?: Catalog;
  /**
   * Opens the store in the background: the transport is up and answers `initialize` and `tools/list` at once, and
   * tool calls wait for the store. A full store takes ~30 s to open (a synchronous native call that holds the event
   * loop) plus its name index, longer than an MCP client waits for `initialize`.
   */
  open?: () => Promise<OpenedStore>;
  transport: 'stdio' | { http: number };
  record: boolean;
  /** Tags the stdio session (HTTP sessions use ?run=<id>). */
  runId?: string;
  log?: (msg: string) => void;
  /** How long a tool call waits for a store that is still opening before answering "still opening". Default 30 s. */
  readyWaitMs?: number;
}

/** Answered to a tool call while the store is still opening: the client should call again. */
export class StoreNotReady extends Error {}

const READY_WAIT_MS = 30_000;
/** Opening starts this long after the client listed the tools, so that answer is written before the open blocks. */
const AFTER_LIST_MS = 100;
const AFTER_INIT_MS = 1_500;
const FALLBACK_MS = 5_000;

/** The store behind the server, opened once, when the client is connected (or when a tool call needs it). */
class StoreGate {
  private promise: Promise<OpenedStore> | null = null;
  private value: OpenedStore | null = null;
  private failure: Error | null = null;
  private t0 = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private due = Infinity;

  constructor(
    private readonly open: () => Promise<OpenedStore>,
    private readonly prepare: (s: OpenedStore) => Promise<void>,
    private readonly log: (msg: string) => void,
  ) {}

  begin(): Promise<OpenedStore> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.promise) {
      this.t0 = Date.now();
      this.promise = (async () => {
        const s = await this.open();
        await this.prepare(s);
        return s;
      })();
      this.promise.then(
        (v) => (this.value = v),
        (e) => {
          this.failure = e instanceof Error ? e : new Error(String(e));
          this.log(`could not open the store: ${this.failure.message}`);
        },
      );
    }
    return this.promise;
  }

  /** Starts opening in `ms`, unless it already started or is due sooner. */
  soon(ms: number): void {
    if (this.promise || Date.now() + ms >= this.due) return;
    if (this.timer) clearTimeout(this.timer);
    this.due = Date.now() + ms;
    this.timer = setTimeout(() => void this.begin().catch(() => undefined), ms);
    this.timer.unref?.();
  }

  /** The open store; waits up to `waitMs` for it, then refuses with how long it has been opening. */
  async get(waitMs: number): Promise<OpenedStore> {
    if (this.value) return this.value;
    if (this.failure) throw this.failure;
    const p = this.begin();
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([p.then(() => undefined, () => undefined), new Promise<void>((r) => (timer = setTimeout(r, waitMs)))]);
    clearTimeout(timer);
    if (this.value) return this.value;
    if (this.failure) throw this.failure;
    throw new StoreNotReady(
      `The store is still opening (${Math.round((Date.now() - this.t0) / 1000)} s so far; the full graph takes about a minute ` +
        `to open and index its names, the slice a few seconds). Call the tool again shortly.`,
    );
  }

  close(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}

/** One client's walk. Its WalkSession is made once the store is open. */
class SessionSlot {
  private s: WalkSession | null = null;

  constructor(
    readonly runId: string | undefined,
    private readonly gate: StoreGate,
    private readonly make: (store: OpenedStore) => WalkSession,
    private readonly waitMs: number,
  ) {}

  async call(tool: string, args: unknown): Promise<unknown> {
    const store = await this.gate.get(this.waitMs);
    this.s ??= this.make(store);
    return this.s.call(tool, args);
  }

  snapshot(): ReturnType<WalkSession['snapshot']> {
    const empty: WalkState = { goal: '', steps: [], pattern: null, cypher: null, frontier: null };
    return this.s ? this.s.snapshot() : { state: empty };
  }

  dispose(): void {
    this.s?.dispose();
  }
}

export interface McpHooks {
  /** After the client listed the tools. */
  onListTools?: () => void;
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

/**
 * An MCP server bound to one walk session. `catalog` may be a function when the store is still opening: the
 * resource then waits for it, as tool calls do.
 */
export function createMcpServer(
  session: Pick<WalkSession, 'call'>,
  catalog?: Catalog | (() => Promise<Catalog>),
  hooks: McpHooks = {},
): Server {
  // The instructions are the evaluated agent's own guidance (mcpInstructions), so every client walks with it.
  const server = new Server({ name: 'ferrata', version: '0.1.0' }, { capabilities: { tools: {}, resources: {} }, instructions: mcpInstructions() });
  const defs = toolDefs();
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    hooks.onListTools?.();
    return { tools: defs };
  });
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const { name, arguments: args } = req.params;
    if (!TOOL_NAMES.has(name)) return { isError: true, content: [{ type: 'text', text: `unknown tool: ${name}` }] };
    try {
      const out = await session.call(name, args);
      return { content: [{ type: 'text', text: JSON.stringify(out, (_k, v) => (typeof v === 'bigint' ? Number(v) : v)) }] };
    } catch (e) {
      if (e instanceof StoreNotReady) return { isError: true, content: [{ type: 'text', text: e.message }] };
      return { isError: true, content: [{ type: 'text', text: `${name} failed: ${e instanceof Error ? e.message : String(e)}` }] };
    }
  });
  if (catalog) {
    server.setRequestHandler(ListResourcesRequestSchema, async () => ({
      resources: [{ uri: CATALOG_URI, name: 'catalog', description: 'Labels, relationship types and properties in the store.', mimeType: 'text/markdown' }],
    }));
    server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
      if (req.params.uri !== CATALOG_URI) throw new Error(`unknown resource: ${req.params.uri}`);
      const c = typeof catalog === 'function' ? await catalog() : catalog;
      return { contents: [{ uri: CATALOG_URI, mimeType: 'text/markdown', text: catalogMarkdown(c) }] };
    });
  }
  return server;
}

class HttpError extends Error {
  /** `close`: the request body was left unread, so the connection must not carry another request. */
  constructor(readonly status: number, message: string, readonly close = false) {
    super(message);
  }
}

const MAX_BODY = 4_000_000;
const MAX_RUNS = 1000;

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > MAX_BODY) throw new HttpError(413, 'request body too large', true);
    chunks.push(c as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    return text ? JSON.parse(text) : undefined;
  } catch {
    throw new HttpError(400, 'request body is not valid JSON');
  }
}

const LOCAL_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
const LOCAL_ORIGIN = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;

const send = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body, (_k, v) => (typeof v === 'bigint' ? Number(v) : v)));
};
const rpcError = (res: ServerResponse, status: number, message: string) =>
  send(res, status, { jsonrpc: '2.0', error: { code: -32000, message }, id: null });

export async function startMcp(o: McpOptions): Promise<{ close(): Promise<void>; url?: string; port?: number }> {
  const log = o.log ?? stderr;
  const transport = o.transport;
  const waitMs = o.readyWaitMs ?? READY_WAIT_MS;
  let open = o.open;
  if (!open) {
    if (!o.engine || !o.catalog) throw new Error('startMcp needs an open store (engine and catalog) or open()');
    const store = { engine: o.engine, catalog: o.catalog };
    open = async () => store;
  }
  const gate = new StoreGate(open, (s) => WalkSession.prepare(s.engine, o.record), log);
  // A store passed in open is ready before the transport starts; `open` runs in the background.
  if (!o.open) await gate.begin();
  const slot = (runId?: string) =>
    new SessionSlot(runId, gate, (s) => new WalkSession({ engine: s.engine, catalog: s.catalog, record: o.record, runId, log }), waitMs);
  const catalog = async () => (await gate.get(waitMs)).catalog;
  const hooks: McpHooks = { onListTools: () => gate.soon(AFTER_LIST_MS) };
  const serverFor = (session: SessionSlot) => {
    const server = createMcpServer(session, catalog, hooks);
    server.oninitialized = () => gate.soon(AFTER_INIT_MS);
    return server;
  };

  if (transport === 'stdio') {
    const server = serverFor(slot(o.runId ?? process.env.FERRATA_RUN));
    await server.connect(new StdioServerTransport());
    gate.soon(FALLBACK_MS);
    return {
      close: async () => {
        gate.close();
        await server.close();
      },
    };
  }

  const live = new Map<string, { transport: StreamableHTTPServerTransport; server: Server }>();
  /** Live runs hold their session; finished runs keep only a capped snapshot. Oldest are dropped first. */
  const runs = new Map<string, { session?: SessionSlot; done?: ReturnType<SessionSlot['snapshot']> }>();
  const remember = (id: string, entry: { session?: SessionSlot; done?: ReturnType<SessionSlot['snapshot']> }) => {
    runs.delete(id);
    runs.set(id, entry);
    while (runs.size > MAX_RUNS) {
      // finished runs go first; a live run is only dropped if every entry is live
      const victim = [...runs].find(([, v]) => v.done)?.[0] ?? (runs.keys().next().value as string);
      runs.delete(victim);
    }
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    // DNS-rebinding guard: only loopback names, and no foreign browser origins.
    const origin = req.headers.origin;
    if (!LOCAL_HOST.test(req.headers.host ?? '') || (origin !== undefined && !LOCAL_ORIGIN.test(origin))) return send(res, 403, { error: 'forbidden host or origin' });
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const run = /^\/runs\/([^/]+)$/.exec(url.pathname);
    if (run && req.method === 'GET') {
      let id: string;
      try {
        id = decodeURIComponent(run[1]!);
      } catch {
        return send(res, 400, { error: 'bad run id' });
      }
      const r = runs.get(id);
      if (!r) return send(res, 404, { error: 'unknown run' });
      return send(res, 200, r.session ? r.session.snapshot() : r.done);
    }
    if (url.pathname !== '/mcp') return send(res, 404, { error: 'not found' });

    const sid = req.headers['mcp-session-id'];
    const existing = typeof sid === 'string' ? live.get(sid) : undefined;
    if (req.method === 'POST') {
      const body = await readBody(req);
      if (existing) return existing.transport.handleRequest(req, res, body);
      // An unknown session id is 404, so the client starts a new session (MCP Streamable HTTP); a missing one is 400.
      if (sid) return rpcError(res, 404, 'unknown session; send initialize again');
      if (!isInitializeRequest(body)) return rpcError(res, 400, 'no session id; send initialize first');
      const runId = url.searchParams.get('run') ?? undefined;
      if (runId && runs.get(runId)?.session) return rpcError(res, 409, `run ${runId} is already live`);
      const session = slot(runId);
      const server = serverFor(session);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: randomUUID,
        onsessioninitialized: (id) => {
          live.set(id, { transport, server });
          if (session.runId) remember(session.runId, { session });
        },
      });
      transport.onclose = () => {
        if (transport.sessionId) live.delete(transport.sessionId);
        if (session.runId && runs.get(session.runId)?.session === session) remember(session.runId, { done: session.snapshot() });
        session.dispose();
      };
      await server.connect(transport);
      return transport.handleRequest(req, res, body);
    }
    if (req.method === 'GET' || req.method === 'DELETE') {
      if (!existing) return sid ? rpcError(res, 404, 'unknown session; send initialize again') : rpcError(res, 400, 'no session id');
      return existing.transport.handleRequest(req, res);
    }
    return send(res, 405, { error: 'method not allowed' });
  };

  const http: HttpServer = createServer((req, res) => {
    handle(req, res).catch((e) => {
      log(`request failed: ${e instanceof Error ? e.message : String(e)}`);
      const status = e instanceof HttpError ? e.status : 500;
      // A reply before the whole body is read closes the connection: a client that reuses it (Node 22's fetch does)
      // would otherwise send its next request into the unread rest of this body, and wait for an answer forever.
      if (e instanceof HttpError && e.close && !res.headersSent) res.setHeader('connection', 'close');
      if (!res.headersSent) rpcError(res, status, e instanceof HttpError ? e.message : 'internal error');
      else res.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(transport.http, '127.0.0.1', () => resolve());
  });
  const port = (http.address() as { port: number }).port;
  gate.soon(FALLBACK_MS);
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      gate.close();
      await Promise.allSettled([...live.values()].map((l) => l.server.close()));
      live.clear();
      http.closeAllConnections?.();
      await new Promise<void>((r) => http.close(() => r()));
    },
  };
}
