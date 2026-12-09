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
/** port -> token, for raw(). */
const servers = new Map<number, string>();
const start = async (o: Parameters<typeof startUi>[0]) => {
  const s = await startUi(o);
  servers.set(s.port, s.token);
  return s;
};

beforeAll(async () => {
  engine = await openFixture({ readOnly: true });
  web = tmp();
  writeFileSync(join(web, 'index.html'), '<!doctype html><title>ferrata</title>');
  mkdirSync(join(web, 'assets'));
  writeFileSync(join(web, 'assets', 'app.js'), 'export {};');
  ui = await start({ engine, port: 0, webDir: web });
});
afterAll(async () => {
  await ui.close();
  await engine.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** Raw request, so Host, Origin and the token can be forged. Sends the server's token unless `headers` sets one. */
function raw(port: number, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const token = servers.get(port);
  return new Promise<{ status: number; type: string; text: string; headers: Record<string, unknown> }>((resolve, reject) => {
    const data = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
    const all: Record<string, string> = { ...(data ? { 'content-type': 'application/json' } : {}), ...(token ? { 'x-ferrata-token': token } : {}), ...headers };
    for (const [k, v] of Object.entries(all)) if (v === '') delete all[k];
    const req = request(
      { host: '127.0.0.1', port, method, path, headers: all },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, type: String(res.headers['content-type'] ?? ''), text, headers: res.headers }));
      },
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

describe('ui server', () => {
  it('ui server refuses writes', async () => {
    for (const cypher of [
      'CREATE (n:Entity {node_id: 9}) RETURN n',
      '  merge (n:X)',
      'DROP INDEX ferrata_names',
      '/* c */ CREATE (n:X)',
      'MATCH (n) CALL { WITH n CREATE (:X) } RETURN n',
      'MATCH (n:Entity) WITH n LIMIT 1 SET n.x = 1',
      'CALL db.create.setNodeVectorProperty',
      'CALL/**/db.create.setNodeVectorProperty',
      'MATCH (`n`) DELETE`n`',
      'MATCH (`n`) SET`n`.x = 1',
      'MATCH (`n`) REMOVE`n`.x',
      'MATCH (`n`) DETACH DELETE`n`',
      'MATCH (n) // x\rDELETE n',
      "CALL/*x*/db.create.setNodeVectorProperty(n, 'k', [1.0])",
      'call\n// c\n db.create.x',
    ]) {
      const r = await raw(ui.port, 'POST', '/query', { cypher });
      expect(r.status, cypher).toBe(403);
      expect(JSON.parse(r.text).error, cypher).toMatch(/read-only/);
    }
    // The guard itself refuses it (not only the read-only handle behind it): a // comment ends at \r.
    const cr = await raw(ui.port, 'POST', '/query', { cypher: 'MATCH (n) // x\rDELETE n' });
    expect(JSON.parse(cr.text).error).toBe('write statements are refused: this engine is read-only');
    // On the read-only handle too: LOAD CSV reads local files.
    for (const cypher of ["LOAD CSV FROM 'file:///etc/passwd' AS r RETURN r", "MATCH (n) WITH n LIMIT 1 LOAD CSV FROM 'file:///c:/x' AS r RETURN r"]) {
      const r = await raw(ui.port, 'POST', '/query', { cypher });
      expect(r.status, cypher).toBe(403);
      expect(JSON.parse(r.text).error).toMatch(/LOAD CSV/);
    }
    // Over HTTP the engine surfaces the refusal as an error with the status.
    const err = await openHttp(ui.url, { token: ui.token }).query('CREATE (:Entity)').catch((e) => e);
    expect(err).toBeInstanceOf(HttpEngineError);
    expect(err.status).toBe(403);
  });

  it('ui server /meta', async () => {
    const meta = await fetchMeta(ui.url);
    const nodes = Number((await engine.query('MATCH (n) RETURN count(n) AS c')).rows[0]!.c);
    const rels = Number((await engine.query('MATCH ()-[r]->() RETURN count(r) AS c')).rows[0]!.c);
    expect(meta).toEqual({ mode: 'full', nodes, rels, record: false, banner: `full graph · ${nodes} nodes` });
  });

  it('wants its token on /query and /ledger, not on /meta', async () => {
    for (const token of ['', 'wrong', ui.token.slice(1)]) {
      const q = await raw(ui.port, 'POST', '/query', { cypher: 'RETURN 1 AS n' }, { 'x-ferrata-token': token });
      expect(q.status, token).toBe(401);
      expect((await raw(ui.port, 'POST', '/ledger/walk', {}, { 'x-ferrata-token': token })).status).toBe(401);
    }
    expect((await raw(ui.port, 'GET', '/meta', undefined, { 'x-ferrata-token': '' })).status).toBe(200);
    const err = await openHttp(ui.url).query('RETURN 1 AS n').catch((e) => e);
    expect(err).toBeInstanceOf(HttpEngineError);
    expect(err.status).toBe(401);
    expect(ui.token.length).toBeGreaterThanOrEqual(24);
  });

  it('a body over the limit is 413 and closes the connection; the next requests are answered', async () => {
    const headers = { 'content-type': 'application/json', 'x-ferrata-token': ui.token };
    const huge = await fetch(`${ui.url}/query`, { method: 'POST', headers, body: 'x'.repeat(4_100_000) });
    expect(huge.status).toBe(413);
    expect(huge.headers.get('connection')).toBe('close');
    for (let i = 0; i < 3; i++) {
      const r = await fetch(`${ui.url}/query`, { method: 'POST', headers, body: JSON.stringify({ cypher: 'RETURN 1 AS n' }) });
      expect(r.status).toBe(200);
    }
  });

  it('answers reads with columns and rows, values as params', async () => {
    const r = await raw(ui.port, 'POST', '/query', {
      cypher: 'MATCH (i:Intermediary) WHERE i.name = $n RETURN i.node_id AS id ORDER BY id',
      params: { n: 'MOSSACK FONSECA & CO.' },
    });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.text)).toEqual({ columns: ['id'], rows: [{ id: 3001 }, { id: 3002 }] });
    // Quoted keys that are write words are properties, not clauses.
    const keys = await raw(ui.port, 'POST', '/query', { cypher: 'MATCH (n:Entity {node_id: 1001}) RETURN n.`settings` AS a, n.`set` AS b, n.`delete` AS c' });
    expect(keys.status).toBe(200);
    expect(JSON.parse(keys.text).rows).toEqual([{ a: null, b: null, c: null }]);
    const bad = await raw(ui.port, 'POST', '/query', { cypher: 'MATCH (n RETURN n' });
    expect(bad.status).toBe(400);
    expect((await raw(ui.port, 'POST', '/query', { params: {} })).status).toBe(400);
    expect((await raw(ui.port, 'POST', '/query', '{not json')).status).toBe(400);
  });

  it('serves the cursor over the http engine', async () => {
    const http = openHttp(ui.url, { token: ui.token });
    expect(http.kind).toBe('http');
    const cat = await loadCatalog(http);
    const c = new Cursor(http, cat ?? (await buildCatalog(engine)));
    const f = await c.find('MOSSACK FONSECA & CO.');
    if (!f.ok) throw new Error(f.refusal.message);
    expect(f.hits.map((h) => h.nodeId)).toEqual([3001, 3002]);
    const p = await http.profile!('MATCH (e:Entity) RETURN count(e) AS c');
    expect(p.rows).toEqual([{ c: 10 }]);
    // A whole walk passes the write guard: every statement the cursor sends is a read.
    for (const step of [() => c.focus(3001), () => c.hop('intermediary_of', 'out'), () => c.look(), () => c.filter('jurisdiction', '=', 'BVI'), () => c.filter('status', '=', 'Shelf company'), () => c.hop('officer_of', 'in', 'Officer')]) {
      const r = await step();
      if (!r.ok) throw new Error(r.refusal.message);
    }
    const a = await c.answer({ return: [{ v: 'o2', key: 'name' }, { v: 'e1', agg: 'count', distinct: true }], orderBy: [{ item: 1, desc: true }, { item: 0 }] });
    if (!a.ok) throw new Error(a.refusal.message);
    expect(a.result.rows.length).toBeGreaterThan(0);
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
    // The page carries the token, where the http engine finds it.
    expect(index.text).toContain(`<meta name="ferrata-token" content="${ui.token}">`);
    // A page with the token is never framed by another site.
    expect(index.headers['x-frame-options']).toBe('DENY');
    expect(index.headers['content-security-policy']).toBe("frame-ancestors 'none'");
    expect((await raw(ui.port, 'GET', '/app')).text).toContain('<title>ferrata</title>');
    const js = await raw(ui.port, 'GET', '/assets/app.js');
    expect(js.type).toMatch(/javascript/);
    expect((await raw(ui.port, 'GET', '/assets/missing.js')).status).toBe(404);
    expect((await raw(ui.port, 'GET', '/..%2f..%2fpackage.json')).status).toBe(404);
  });

  it('says so when the web app is not built', async () => {
    const bare = await start({ engine, port: 0, webDir: join(tmp(), 'no-dist') });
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
    const rec = await start({ engine: w, record: true, port: 0, webDir: join(tmp(), 'none'), embed: async () => new Float32Array(384).fill(0.05) });
    const auth = { token: rec.token };
    try {
      expect((await fetchMeta(rec.url)).record).toBe(true);
      for (const cypher of ['MATCH (n:Entity) DETACH DELETE n', 'MATCH (n:Entity) SET n.x = 1 RETURN n', 'CREATE (:X)', 'INSERT (:X)', 'MATCH (a:Entity) INSERT (a)-[:R]->(:Y)']) {
        expect((await raw(rec.port, 'POST', '/query', { cypher })).status, cypher).toBe(403);
      }
      // Fields a page may not set (a win, an eval run id, spend) are dropped: a win takes /ledger/confirm.
      const { walkId, routeId } = await postWalk(rec.url, {
        goal: 'shelf companies of Mossack', outcome: 'answered', ms: 5, win: true, runId: 'eval-small-F.q1', questionId: 'q1', usd: 9,
        steps: [{ i: 0, op: 'focus', args: { nodeId: 3001 }, ok: true, frontier: 1, menuSize: 3, sawNodeIds: [3001], ms: 1 }],
        pattern: { anchor: { v: 'i0', label: 'Intermediary', filters: [], nodeId: 3001 }, hops: [] },
        answerNodeIds: [3001],
      }, auth);
      expect(walkId).toMatch(/^w_/);
      expect(routeId).toMatch(/^r_/);
      const saw = await w.query('MATCH (w:Walk {id: $id})-[:STEP]->(:Step)-[:SAW]->(n) RETURN w.method AS m, n.node_id AS id', { id: walkId });
      expect(saw.rows).toEqual([{ m: 'human', id: 3001 }]);
      const kept = await w.query('MATCH (w:Walk {id: $id})-[:FOLLOWED]->(r:Route) RETURN w.confirmed AS c, w.runId AS run, w.questionId AS q, w.usd AS usd, r.wins AS wins', { id: walkId });
      expect(kept.rows).toEqual([{ c: false, run: null, q: null, usd: null, wins: 0 }]);
      expect(await confirmWalkAt(rec.url, walkId, auth)).toEqual({ walkId, confirmed: true });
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

describe('ui server: the plan gate', () => {
  const BS = String.fromCharCode(92);
  const NEL = String.fromCharCode(0x85);
  const u = (hex: string) => BS + 'u' + hex;

  it("refuses on Relate's plan what the text alone does not show, on a recording store; reads with read-only procedures pass", async () => {
    const w = await openFixture();
    await writeCatalog(w, await buildCatalog(w));
    const rec = await start({ engine: w, record: true, port: 0, webDir: join(tmp(), 'none'), embed: async () => new Float32Array(384).fill(0.05) });
    const nodes = async () => Number((await w.query('MATCH (n) RETURN count(n) AS c')).rows[0]!.c);
    const props = async () => (await w.query('MATCH (n) WHERE n.x IS NOT NULL OR n:Pwn OR n:P RETURN count(n) AS c')).rows[0]!.c;
    try {
      const before = await nodes();
      // Keywords spelled with escapes, quoted dotted procedure names, NEL inside a name: Relate runs every one.
      for (const cypher of [
        `MATCH (n) ${u('0053')}ET n.x = 42`,
        `${u('0049')}NSERT (:X)`,
        `${u('004C')}OAD CSV FROM 'file:///x' AS r RETURN r`,
        "MATCH (n:Entity) CALL `apoc.create.addLabels`(n, ['Pwn']) YIELD node RETURN node",
        "MATCH (a:Entity), (b:Officer) CALL `apoc.merge.relationship`(a, 'T', {}, {}, b, {}) YIELD rel RETURN rel",
        "MATCH (n:Entity) CALL `db.create.setNodeVectorProperty`(n, 'x', [1.0])",
        `MATCH (n:Entity) CALL apoc${NEL}.create.addLabels(n, ['P']) YIELD node RETURN node`,
      ]) {
        expect((await raw(rec.port, 'POST', '/query', { cypher })).status, cypher).toBe(403);
      }
      // The text shows nothing here; the plan does: a CALL subquery (read and write class), a procedure off the list.
      for (const [cypher, why] of [
        ['MATCH (n:Entity) CALL (n) { MATCH (n)--(m) RETURN count(m) AS k } RETURN k', /plans this statement as a read and write/],
        ['CALL db.awaitIndexes()', /procedure db.awaitIndexes is refused/],
      ] as const) {
        const r = await raw(rec.port, 'POST', '/query', { cypher });
        expect(r.status, cypher).toBe(403);
        expect(JSON.parse(r.text).error, cypher).toMatch(why);
      }
      // Calls inside COUNT/COLLECT/EXISTS {} (not in the plan tree), admin statements and other graphs.
      for (const cypher of [
        'RETURN COLLECT { CALL tx.getMetaData() YIELD metadata RETURN metadata } AS c',
        'RETURN COUNT { CALL db.awaitIndexes() } AS c',
        'MATCH (n:Entity) WHERE EXISTS { CALL dbms.listConfig() YIELD name RETURN name } RETURN n',
        "RETURN COUNT { CALL db.createLabel('Hid') } AS c",
        "TERMINATE TRANSACTIONS 'x'",
        'SHOW TRANSACTIONS',
        'SHOW SETTINGS',
        'SHOW INDEXES',
        'USE system SHOW DATABASES',
      ]) {
        expect((await raw(rec.port, 'POST', '/query', { cypher })).status, cypher).toBe(403);
      }
      for (const cypher of ['RETURN COLLECT { CALL db.labels() YIELD label RETURN label } AS c', 'USE neo4j MATCH (n:Entity) RETURN count(n) AS c']) {
        const r = await raw(rec.port, 'POST', '/query', { cypher });
        expect(r.status, cypher + ' ' + r.text).toBe(200);
      }
      expect(await nodes()).toBe(before);
      expect(Number(await props())).toBe(0);
      // Reads, procedures and vector search included, still run.
      const labels = await raw(rec.port, 'POST', '/query', { cypher: 'CALL db.labels() YIELD label RETURN label ORDER BY label' });
      expect(labels.status).toBe(200);
      expect(JSON.parse(labels.text).rows).toContainEqual({ label: 'Entity' });
      const near = await raw(rec.port, 'POST', '/query', {
        cypher: 'MATCH (r:Route) SEARCH r IN (VECTOR INDEX route_goal FOR $q WHERE r.wins >= 0 LIMIT 3) SCORE AS s RETURN r.id AS id, s',
        params: { q: new Array(384).fill(0.05) },
      });
      expect(near.status, near.text).toBe(200);
      const prof = await raw(rec.port, 'POST', '/query', { cypher: 'MATCH (n:Entity) RETURN count(n) AS c', profile: true });
      expect(prof.status).toBe(200);
      // A syntax error is the engine's error, as before: nothing ran.
      expect((await raw(rec.port, 'POST', '/query', { cypher: 'MATCH (n RETURN n' })).status).toBe(400);
    } finally {
      await rec.close();
      await w.close();
    }
  });

  it('runs nothing on an engine that cannot plan', async () => {
    const e = await openFixture({ readOnly: true });
    const noPlan: Engine = { ...e, explain: undefined };
    const s = await start({ engine: noPlan, port: 0, webDir: join(tmp(), 'none') });
    try {
      const r = await raw(s.port, 'POST', '/query', { cypher: 'RETURN 1 AS n' });
      expect(r.status).toBe(403);
      expect(JSON.parse(r.text).error).toMatch(/cannot plan/);
    } finally {
      await s.close();
      await e.close();
    }
  });
});
