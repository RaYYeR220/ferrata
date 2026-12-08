import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Cursor, loadCatalog, writeCatalog, buildCatalog, type Engine } from '@ferrata/core';
import { fetchMeta, HttpEngineError, openHttp, postWalk, confirmWalkAt } from '@ferrata/engine-http';
import { openFixture } from '../../../packages/core/test/fixture/open';
import { startUi } from '../src/ui/server';

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'ferrata-ui-'));
  dirs.push(d);
  return d;
};

let engine: Engine;
let ui: Awaited<ReturnType<typeof startUi>>;
let web: string;

beforeAll(async () => {
  engine = await openFixture({ readOnly: true });
  web = tmp();
  writeFileSync(join(web, 'index.html'), '<!doctype html><title>ferrata</title>');
  mkdirSync(join(web, 'assets'));
  writeFileSync(join(web, 'assets', 'app.js'), 'export {};');
  ui = await startUi({ engine, port: 0, webDir: web });
});
afterAll(async () => {
  await ui.close();
  await engine.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** Raw request, so Host and Origin can be forged. */
function raw(port: number, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; type: string; text: string }>((resolve, reject) => {
    const data = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
    const req = request(
      { host: '127.0.0.1', port, method, path, headers: { ...(data ? { 'content-type': 'application/json' } : {}), ...headers } },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, type: String(res.headers['content-type'] ?? ''), text }));
      },
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

describe('ui server', () => {
  it('ui server refuses writes', async () => {
    for (const cypher of ['CREATE (n:Entity {node_id: 9}) RETURN n', '  merge (n:X)', 'DROP INDEX ferrata_names', "LOAD CSV FROM 'file:///x' AS r RETURN r"]) {
      const r = await raw(ui.port, 'POST', '/query', { cypher });
      expect(r.status, cypher).toBe(403);
      expect(JSON.parse(r.text).error).toMatch(/read-only/);
    }
    // Over HTTP the engine surfaces the refusal as an error with the status.
    const err = await openHttp(ui.url).query('CREATE (:Entity)').catch((e) => e);
    expect(err).toBeInstanceOf(HttpEngineError);
    expect(err.status).toBe(403);
  });

  it('ui server /meta', async () => {
    const meta = await fetchMeta(ui.url);
    const nodes = Number((await engine.query('MATCH (n) RETURN count(n) AS c')).rows[0]!.c);
    const rels = Number((await engine.query('MATCH ()-[r]->() RETURN count(r) AS c')).rows[0]!.c);
    expect(meta).toEqual({ mode: 'full', nodes, rels, record: false });
  });

  it('answers reads with columns and rows, values as params', async () => {
    const r = await raw(ui.port, 'POST', '/query', {
      cypher: 'MATCH (i:Intermediary) WHERE i.name = $n RETURN i.node_id AS id ORDER BY id',
      params: { n: 'MOSSACK FONSECA & CO.' },
    });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.text)).toEqual({ columns: ['id'], rows: [{ id: 3001 }, { id: 3002 }] });
    const bad = await raw(ui.port, 'POST', '/query', { cypher: 'MATCH (n RETURN n' });
    expect(bad.status).toBe(400);
    expect((await raw(ui.port, 'POST', '/query', { params: {} })).status).toBe(400);
    expect((await raw(ui.port, 'POST', '/query', '{not json')).status).toBe(400);
  });

  it('serves the cursor over the http engine', async () => {
    const http = openHttp(ui.url);
    expect(http.kind).toBe('http');
    const cat = await loadCatalog(http);
    const c = new Cursor(http, cat ?? (await buildCatalog(engine)));
    const f = await c.find('MOSSACK FONSECA & CO.');
    if (!f.ok) throw new Error(f.refusal.message);
    expect(f.hits.map((h) => h.nodeId)).toEqual([3001, 3002]);
    const p = await http.profile!('MATCH (e:Entity) RETURN count(e) AS c');
    expect(p.rows).toEqual([{ c: 10 }]);
  });

  it('only answers loopback hosts and origins', async () => {
    expect((await raw(ui.port, 'GET', '/meta', undefined, { host: 'evil.example' })).status).toBe(403);
    expect((await raw(ui.port, 'POST', '/query', { cypher: 'RETURN 1' }, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await raw(ui.port, 'GET', '/meta', undefined, { host: `localhost:${ui.port}`, origin: `http://localhost:${ui.port}` })).status).toBe(200);
  });

  it('keeps the ledger closed without --record', async () => {
    const r = await raw(ui.port, 'POST', '/ledger/walk', { goal: 'x', steps: [], outcome: 'gave_up', ms: 1, pattern: null });
    expect(r.status).toBe(403);
    expect((await raw(ui.port, 'POST', '/ledger/confirm/w_1')).status).toBe(403);
  });

  it('serves the web build, with the app routes falling back to index.html', async () => {
    const index = await raw(ui.port, 'GET', '/');
    expect(index.status).toBe(200);
    expect(index.type).toMatch(/text\/html/);
    expect(index.text).toContain('<title>ferrata</title>');
    expect((await raw(ui.port, 'GET', '/app')).text).toContain('<title>ferrata</title>');
    const js = await raw(ui.port, 'GET', '/assets/app.js');
    expect(js.type).toMatch(/javascript/);
    expect((await raw(ui.port, 'GET', '/assets/missing.js')).status).toBe(404);
    expect((await raw(ui.port, 'GET', '/..%2f..%2fpackage.json')).status).toBe(404);
  });

  it('says so when the web app is not built', async () => {
    const bare = await startUi({ engine, port: 0, webDir: join(tmp(), 'no-dist') });
    try {
      const r = await raw(bare.port, 'GET', '/');
      expect(r.status).toBe(200);
      expect(r.text).toMatch(/not built/);
      expect((await raw(bare.port, 'GET', '/meta')).status).toBe(200);
    } finally {
      await bare.close();
    }
  });
});

describe('ui server --record', () => {
  it('records and confirms walks, and still refuses writes on /query', async () => {
    const w = await openFixture();
    await writeCatalog(w, await buildCatalog(w));
    const rec = await startUi({ engine: w, record: true, port: 0, webDir: join(tmp(), 'none'), embed: async () => new Float32Array(384).fill(0.05) });
    try {
      expect((await fetchMeta(rec.url)).record).toBe(true);
      for (const cypher of ['MATCH (n:Entity) DETACH DELETE n', 'MATCH (n:Entity) SET n.x = 1 RETURN n', 'CREATE (:X)']) {
        expect((await raw(rec.port, 'POST', '/query', { cypher })).status, cypher).toBe(403);
      }
      const { walkId, routeId } = await postWalk(rec.url, {
        goal: 'shelf companies of Mossack', outcome: 'answered', ms: 5,
        steps: [{ i: 0, op: 'focus', args: { nodeId: 3001 }, ok: true, frontier: 1, menuSize: 3, sawNodeIds: [3001], ms: 1 }],
        pattern: { anchor: { v: 'i0', label: 'Intermediary', filters: [], nodeId: 3001 }, hops: [] },
        answerNodeIds: [3001],
      });
      expect(walkId).toMatch(/^w_/);
      expect(routeId).toMatch(/^r_/);
      const saw = await w.query('MATCH (w:Walk {id: $id})-[:STEP]->(:Step)-[:SAW]->(n) RETURN w.method AS m, n.node_id AS id', { id: walkId });
      expect(saw.rows).toEqual([{ m: 'human', id: 3001 }]);
      expect(await confirmWalkAt(rec.url, walkId)).toEqual({ walkId, confirmed: true });
      expect((await w.query('MATCH (r:Route) RETURN r.wins AS wins')).rows).toEqual([{ wins: 1 }]);
      const missing = await raw(rec.port, 'POST', '/ledger/confirm/w_nope');
      expect(missing.status).toBe(404);
      const bad = await raw(rec.port, 'POST', '/ledger/walk', { goal: 'x' });
      expect(bad.status).toBe(400);
    } finally {
      await rec.close();
      await w.close();
    }
  });
});
