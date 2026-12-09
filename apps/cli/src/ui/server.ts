// `ferrata ui`: the web app plus an engine transport for it, on 127.0.0.1.
// The page runs the cursor; this server only runs the statements it compiles, on a read-only handle,
// and (with --record) writes walks to the ledger through core's recordWalk/confirmWalk.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { confirmWalk, embed, ensureLedgerSchema, EXCLUDED_LABELS, loadCatalog, prepareNames, recordWalk, type Catalog, type Engine, type WalkRecord } from '@ferrata/core';
import { openNative } from '@ferrata/engine-native';
import { planRefusal, writeRefusal } from '@ferrata/engine-wasm';
import { repoRoot } from './repo';

/** The same default as `ferrata ui --port`. */
export const DEFAULT_UI_PORT = 7400;
/** The header /query and /ledger/* need; the server puts its value in the page as <meta name="ferrata-token">. */
export const TOKEN_HEADER = 'x-ferrata-token';
/** Per-statement bound on the store the server opens itself. */
const STATEMENT_TIMEOUT_MS = 15_000;
const MAX_BODY = 4_000_000;
const MAX_CYPHER = 100_000;
/** /names/search returns at most this many exact namesakes ('THE BEARER' has 70,871 on the full store); `namesakeTotal` counts them all. */
const NAMESAKE_REPLY_CAP = 5_000;

export interface UiOptions {
  /** The store directory; ignored when `engine` is given. Default <repo>/stores/offshoreleaks. */
  store?: string;
  /** An engine the caller opened (tests). */
  engine?: Engine;
  /** Open the store writable and accept /ledger writes. */
  record?: boolean;
  /** 0 picks a free port. Default 7400. */
  port?: number;
  /** The built web app. Default <repo>/apps/web/dist. */
  webDir?: string;
  /** Reported by /meta. Default: 'slice' when the store has the slice.json `ferrata seed` writes, else 'full'. */
  mode?: 'full' | 'slice';
  /** The per-process token /query and /ledger/* require (header x-ferrata-token). Default: 24 random bytes. */
  token?: string;
  /** Goal embedding for recorded routes. Default core's local model. */
  embed?: (text: string) => Promise<Float32Array>;
  log?: (msg: string) => void;
}

export interface UiServer {
  url: string;
  port: number;
  /** Print it at startup: a script that is not the served page needs it for /query. */
  token: string;
  meta: { mode: 'full' | 'slice'; nodes: number; rels: number; record: boolean; banner: string };
  close(): Promise<void>;
}

class HttpError extends Error {
  /** `close`: the request body was left unread, so the connection must not carry another request. */
  constructor(readonly status: number, message: string, readonly close = false) {
    super(message);
  }
}

const LOCAL_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
const LOCAL_ORIGIN = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.wasm': 'application/wasm',
  '.gz': 'application/gzip',
  '.onnx': 'application/octet-stream',
};

/** JSON for engine values: bigints as numbers (strings past 2^53), typed arrays as arrays. */
const replacer = (_k: string, v: unknown) => {
  if (typeof v === 'bigint') return Number.isSafeInteger(Number(v)) ? Number(v) : v.toString();
  if (ArrayBuffer.isView(v)) return Array.from(v as unknown as ArrayLike<number>);
  return v;
};

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body, replacer));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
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

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

const defaultWebDir = () => join(repoRoot(), 'apps', 'web', 'dist');

/** The slice's own description, from the slice.json `ferrata seed` writes into the store it builds. */
function sliceInfo(store: string): { banner?: string } | null {
  try {
    return JSON.parse(readFileSync(join(store, 'slice.json'), 'utf8')) as { banner?: string };
  } catch {
    return null;
  }
}

function sameToken(given: unknown, token: string): boolean {
  if (typeof given !== 'string') return false;
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

const escapeAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

/** The page with the token in a <meta>, where the http engine reads it. */
function withToken(html: string, token: string): string {
  const meta = `<meta name="ferrata-token" content="${escapeAttr(token)}">`;
  return /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (h) => `${h}${meta}`) : meta + html;
}

const count = async (engine: Engine, cypher: string) => Number((await engine.query(cypher)).rows[0]?.c ?? 0);

/**
 * Data totals: every node less the catalog's and the ledger's own (catalog label counts would count an
 * Intermediary:Officer node twice), and the catalog's relationship total (all relationships without one).
 */
async function dataSize(engine: Engine, cat: Catalog | null): Promise<{ nodes: number; rels: number }> {
  let nodes = await count(engine, 'MATCH (n) RETURN count(n) AS c');
  const labels = (await engine.query('CALL db.labels() YIELD label RETURN label')).rows.map((r) => String(r.label));
  for (const l of labels.filter((x) => EXCLUDED_LABELS.has(x))) {
    nodes -= await count(engine, `MATCH (n:\`${l.replace(/`/g, '``')}\`) RETURN count(n) AS c`);
  }
  const rels = cat ? cat.relTypes.reduce((s, r) => s + r.count, 0) : await count(engine, 'MATCH ()-[r]->() RETURN count(r) AS c');
  return { nodes, rels };
}

const OUTCOMES = new Set(['answered', 'gave_up', 'step_cap', 'error']);

/**
 * The walk a page sends, checked enough that recordWalk sees the shape it expects. Only the fields a page may set
 * are kept: never win, runId, questionId or spend (a win takes /ledger/confirm).
 */
function walkFrom(body: unknown): WalkRecord {
  if (!isObject(body)) throw new HttpError(400, 'expected a JSON object');
  const { goal, steps, outcome, ms, pattern } = body;
  if (typeof goal !== 'string' || goal.length === 0 || goal.length > 2000) throw new HttpError(400, 'goal must be a non-empty string');
  if (!Array.isArray(steps) || steps.length > 500 || !steps.every((s) => isObject(s) && Number.isInteger(s.i) && typeof s.op === 'string')) {
    throw new HttpError(400, 'steps must be a list of {i, op, ...}');
  }
  if (typeof outcome !== 'string' || !OUTCOMES.has(outcome)) throw new HttpError(400, `outcome must be one of ${[...OUTCOMES].join(', ')}`);
  if (typeof ms !== 'number' || !Number.isFinite(ms)) throw new HttpError(400, 'ms must be a number');
  if (pattern !== null && pattern !== undefined && !isObject(pattern)) throw new HttpError(400, 'pattern must be an object or null');
  const method = body.method ?? 'human';
  if (method !== 'human' && method !== 'ferrata') throw new HttpError(400, "method must be 'human' or 'ferrata'");
  const answerNodeIds = Array.isArray(body.answerNodeIds) ? body.answerNodeIds.filter((x): x is number => Number.isInteger(x)) : undefined;
  const model = typeof body.model === 'string' && body.model.length <= 200 ? body.model : undefined;
  const cypher = typeof body.cypher === 'string' && body.cypher.length <= MAX_CYPHER ? body.cypher : undefined;
  const params = isObject(body.params) ? body.params : undefined;
  return {
    goal,
    method,
    outcome: outcome as WalkRecord['outcome'],
    ms,
    pattern: (pattern ?? null) as WalkRecord['pattern'],
    steps: steps as unknown as WalkRecord['steps'],
    ...(model ? { model } : {}),
    ...(cypher ? { cypher } : {}),
    ...(params ? { params } : {}),
    ...(answerNodeIds ? { answerNodeIds } : {}),
  };
}

/** Starts the UI server. Opens the store (read-only unless `record`) when no engine is given. */
export async function startUi(o: UiOptions = {}): Promise<UiServer> {
  const log = o.log ?? ((m: string) => process.stderr.write(`ferrata ui: ${m}\n`));
  const record = o.record ?? false;
  const store = o.store ?? join(repoRoot(), 'stores', 'offshoreleaks');
  const token = o.token ?? randomBytes(24).toString('base64url');
  const owned = !o.engine;
  const engine = o.engine ?? openNative(store, { readOnly: !record, timeoutMs: STATEMENT_TIMEOUT_MS });
  if (record) {
    if (engine.readOnly) throw new Error('--record needs a writable store; this one is open read-only');
    await ensureLedgerSchema(engine);
  }
  const slice = o.engine ? null : sliceInfo(store);
  const mode = o.mode ?? (slice ? 'slice' : 'full');
  const catalog = await loadCatalog(engine);
  const size = await dataSize(engine, catalog);
  const banner = mode === 'slice' && slice?.banner ? slice.banner : `${mode === 'slice' ? 'slice' : 'full graph'} · ${size.nodes.toLocaleString('en-US')} nodes`;
  const meta = { mode, ...size, record, banner };
  // Name resolution for the page: built once here, so the page never pulls every name over /query.
  const nameLabels = catalog
    ? catalog.labels.map((l) => ({ name: l.name }))
    : (await engine.query('CALL db.labels() YIELD label RETURN label')).rows.map((r) => String(r.label)).filter((l) => !EXCLUDED_LABELS.has(l)).map((name) => ({ name }));
  const namesStarted = performance.now();
  prepareNames(engine, { labels: nameLabels }).then(
    (ix) => log(`name index ready: ${ix.size.toLocaleString('en-US')} names in ${((performance.now() - namesStarted) / 1000).toFixed(1)} s`),
    (e) => log(`name index failed (retried on the next search): ${e instanceof Error ? e.message : String(e)}`),
  );
  const webDir = resolve(o.webDir ?? defaultWebDir());
  const embedGoal = o.embed ?? embed;
  let warnedEmbed = false;

  const query = async (req: IncomingMessage, res: ServerResponse) => {
    const body = await readJson(req);
    if (!isObject(body) || typeof body.cypher !== 'string' || body.cypher.trim() === '') throw new HttpError(400, 'expected {cypher, params?}');
    if (body.cypher.length > MAX_CYPHER) throw new HttpError(413, 'statement too long');
    if (body.params !== undefined && !isObject(body.params)) throw new HttpError(400, 'params must be an object');
    const cypher = body.cypher;
    // In every mode: a read-only handle still reads files with LOAD CSV, and a recording one writes. The text guard
    // first (cheap), then Relate's own plan of the statement, which runs nothing: only a read with read-only
    // procedures goes on. No plan, no run.
    const refusal = writeRefusal(cypher);
    if (refusal) return send(res, 403, { error: refusal });
    const params = body.params as Record<string, unknown> | undefined;
    if (!engine.explain) return send(res, 403, { error: 'refused: this engine cannot plan a statement, so /query runs nothing on it' });
    try {
      const planned = planRefusal(await engine.explain(cypher, params));
      if (planned) return send(res, 403, { error: planned });
      if (body.profile === true && engine.profile) {
        const p = await engine.profile(cypher, params);
        return send(res, 200, { columns: Object.keys(p.rows[0] ?? {}), rows: p.rows, dbHits: p.dbHits, ms: p.ms });
      }
      const r = await engine.query(cypher, params);
      return send(res, 200, { columns: r.columns, rows: r.rows });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // A write that slipped past the regex meets the read-only handle.
      if (/read.?only/i.test(msg)) return send(res, 403, { error: `refused: ${msg}` });
      return send(res, 400, { error: msg });
    }
  };

  /** The name index's search(), for the page's cursor: {exact, ranked} as NameIndex.search returns them, plus namesakeTotal. */
  const namesSearch = async (req: IncomingMessage, res: ServerResponse) => {
    const body = await readJson(req);
    if (!isObject(body) || typeof body.text !== 'string' || body.text.trim() === '') throw new HttpError(400, 'expected {text, label?, limit?}');
    if (body.text.length > 500) throw new HttpError(400, 'text is limited to 500 characters');
    if (body.label != null && typeof body.label !== 'string') throw new HttpError(400, 'label is a label name');
    const limit = body.limit ?? 20;
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 200) throw new HttpError(400, 'limit is a whole number from 1 to 200');
    const index = await prepareNames(engine, { labels: nameLabels });
    const found = index.search(body.text, { label: typeof body.label === 'string' ? body.label : undefined, candidates: limit });
    const capped = found.exact.length > NAMESAKE_REPLY_CAP;
    send(res, 200, {
      exact: capped ? found.exact.slice(0, NAMESAKE_REPLY_CAP) : found.exact,
      ranked: found.ranked,
      namesakeTotal: found.exact.length,
      ...(capped ? { truncated: true } : {}),
    });
  };

  const ledgerWalk = async (req: IncomingMessage, res: ServerResponse) => {
    const walk = walkFrom(await readJson(req));
    let embedding: Float32Array | undefined;
    if (walk.outcome === 'answered' && walk.pattern) {
      try {
        embedding = await embedGoal(walk.goal);
      } catch (e) {
        if (!warnedEmbed) log(`goal embedding unavailable, recording without a route: ${e instanceof Error ? e.message : String(e)}`);
        warnedEmbed = true;
      }
    }
    const r = await recordWalk(engine, walk, embedding);
    send(res, 200, r);
  };

  const ledgerConfirm = async (res: ServerResponse, walkId: string) => {
    if (!(await confirmWalk(engine, walkId))) return send(res, 404, { error: `no recorded walk with id ${walkId}` });
    send(res, 200, { walkId, confirmed: true });
  };

  const serveStatic = (res: ServerResponse, pathname: string) => {
    if (!existsSync(join(webDir, 'index.html'))) {
      res.writeHead(pathname === '/' ? 200 : 404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(
        pathname === '/'
          ? `Ferrata UI: the web app is not built yet (expected ${webDir}).\n` +
              `Build it with \`npm run build -w apps/web\`. The engine is up: GET /meta, POST /query.\n`
          : 'not found\n',
      );
      return;
    }
    let file = resolve(webDir, '.' + pathname);
    if (file !== webDir && !file.startsWith(webDir + sep)) return send(res, 404, { error: 'not found' });
    if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html');
    if (!existsSync(file)) {
      // The workbench is app/ (its tabs are hashes, e.g. /app/#eval; an old /eval link goes there); other page paths get
      // the landing (index.html); a missing asset is a 404.
      if (extname(pathname) !== '') return send(res, 404, { error: 'not found' });
      if (/^\/eval\/?$/.test(pathname)) return void res.writeHead(302, { location: '/app/#eval' }).end();
      file = join(webDir, 'index.html');
    }
    const type = TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream';
    if (extname(file).toLowerCase() === '.html') {
      // The page carries the token: no other site may frame it (clickjacking a --record UI).
      res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'content-security-policy': "frame-ancestors 'none'" });
      res.end(withToken(readFileSync(file, 'utf8'), token));
      return;
    }
    res.writeHead(200, { 'content-type': type, 'cache-control': 'public, max-age=300' });
    res.end(readFileSync(file));
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    // DNS-rebinding guard: only loopback names, and no foreign browser origins.
    const origin = req.headers.origin;
    if (!LOCAL_HOST.test(req.headers.host ?? '') || (origin !== undefined && !LOCAL_ORIGIN.test(origin))) {
      return send(res, 403, { error: 'forbidden host or origin' });
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    let pathname: string;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      return send(res, 400, { error: 'bad path' });
    }
    const m = req.method ?? 'GET';
    if (pathname === '/meta') return m === 'GET' ? send(res, 200, meta) : send(res, 405, { error: 'method not allowed' });
    if ((pathname === '/query' || pathname === '/names/search' || pathname.startsWith('/ledger/')) && !sameToken(req.headers[TOKEN_HEADER], token)) {
      return send(res, 401, { error: `missing or wrong ${TOKEN_HEADER} header; the page ferrata ui serves carries it` });
    }
    if (pathname === '/query') return m === 'POST' ? query(req, res) : send(res, 405, { error: 'method not allowed' });
    if (pathname === '/names/search') return m === 'POST' ? namesSearch(req, res) : send(res, 405, { error: 'method not allowed' });
    if (pathname.startsWith('/ledger/')) {
      if (m !== 'POST') return send(res, 405, { error: 'method not allowed' });
      if (!record) return send(res, 403, { error: 'the ledger is read-only; start `ferrata ui --record` to record walks' });
      if (pathname === '/ledger/walk') return ledgerWalk(req, res);
      const c = /^\/ledger\/confirm\/([^/]+)$/.exec(pathname);
      if (c) return ledgerConfirm(res, c[1]!);
      return send(res, 404, { error: 'not found' });
    }
    if (m !== 'GET' && m !== 'HEAD') return send(res, 405, { error: 'method not allowed' });
    return serveStatic(res, pathname);
  };

  const http: Server = createServer((req, res) => {
    handle(req, res).catch((e) => {
      const status = e instanceof HttpError ? e.status : 500;
      if (!(e instanceof HttpError)) log(`request failed: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
      // A reply before the whole body is read closes the connection (see the MCP server's handler).
      if (e instanceof HttpError && e.close && !res.headersSent) res.setHeader('connection', 'close');
      if (!res.headersSent) send(res, status, { error: e instanceof HttpError ? e.message : 'internal error' });
      else res.end();
    });
  });
  try {
    await new Promise<void>((ok, fail) => {
      http.once('error', fail);
      http.listen(o.port ?? DEFAULT_UI_PORT, '127.0.0.1', () => ok());
    });
  } catch (e) {
    if (owned) await engine.close();
    throw e;
  }
  const port = (http.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    token,
    meta,
    close: async () => {
      http.closeAllConnections?.();
      await new Promise<void>((r) => http.close(() => r()));
      if (owned) await engine.close();
    },
  };
}
