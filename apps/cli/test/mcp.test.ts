import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildCatalog, type Catalog, type Engine } from '@ferrata/core';
import { openFixture } from '../../../packages/core/test/fixture/open';
import { request } from 'node:http';
import { createMcpServer, startMcp } from '../src/mcp/server';
import { MCP_DROPPED, mcpInstructions, WalkSession } from '../src/mcp/session';
import { ANSWER_SHAPE, cursorTools, SYSTEM_PROMPT } from '@ferrata/agent';

const TOOLS = ['find', 'start', 'focus', 'look', 'filter', 'hop', 'filter_rel', 'back', 'connect', 'answer', 'routes', 'confirm', 'reset'];

let engine: Engine;
let catalog: Catalog;

beforeAll(async () => {
  engine = await openFixture({ readOnly: true });
  catalog = await buildCatalog(engine);
});
afterAll(() => engine.close());

async function inMemoryClient() {
  const session = new WalkSession({ engine, catalog, record: false });
  const server = createMcpServer(session, catalog);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 't', version: '0' });
  await Promise.all([server.connect(a), client.connect(b)]);
  return { client, session };
}

const call = async (c: Client, name: string, args: Record<string, unknown> = {}) => {
  const r = await c.callTool({ name, arguments: args });
  const text = (r.content as { type: string; text: string }[])[0]!.text;
  return JSON.parse(text) as any;
};

describe('mcp (in-memory)', () => {
  it('lists tools', async () => {
    const { client } = await inMemoryClient();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...TOOLS].sort());
    for (const t of tools) expect(t.description && !t.description.includes('\n')).toBeTruthy();
  });

  it("tool text is the evaluated agent's: the frozen cursorTools descriptions, plus the MCP-only extras", async () => {
    const { client } = await inMemoryClient();
    const { tools } = await client.listTools();
    const frozen = (cursorTools({ routes: true }) as { function: { name: string; description: string; parameters: { properties: Record<string, unknown> } } }[]).map((t) => t.function);
    for (const f of frozen) {
      const t = tools.find((x) => x.name === f.name)!;
      expect(t.description).toBe(f.description);
      // the argument descriptions are the agent's too; find and start add only the optional goal
      const props = (t.inputSchema as { properties: Record<string, unknown> }).properties;
      for (const [k, v] of Object.entries(f.parameters.properties)) expect(props[k]).toEqual(v);
      expect(Object.keys(props).filter((k) => !(k in f.parameters.properties))).toEqual(f.name === 'find' || f.name === 'start' ? ['goal'] : []);
    }
    const extras = tools.filter((t) => !frozen.some((f) => f.name === t.name)).map((t) => t.name).sort();
    expect(extras).toEqual(['confirm', 'reset']);
  });

  it("initialize carries the evaluated agent's system prompt as the server instructions, minus its loop-only text", async () => {
    const { client } = await inMemoryClient();
    const text = client.getInstructions()!;
    expect(text).toBe(mcpInstructions());
    // exactly two deletions, nothing reworded: the loop line, and the sentence that forbids a text reply
    expect(MCP_DROPPED).toEqual({
      line: 'Every turn you see the goal, the steps taken so far, the current walk and the result of your last step. Call exactly one tool.',
      sentence: 'Never reply with plain text.',
    });
    expect(text).toBe(SYSTEM_PROMPT.replace(`\n\n${MCP_DROPPED.line}\n`, '\n').replace(` ${MCP_DROPPED.sentence}`, ''));
    expect(text).not.toContain(MCP_DROPPED.sentence);
    expect(text).toContain('Variables are named in the walk, for example e1. Always finish with answer.\n');
    // every other line of the prompt is served verbatim, in order
    const kept = SYSTEM_PROMPT.split('\n').filter((l) => l !== MCP_DROPPED.line && !l.includes(MCP_DROPPED.sentence));
    expect(kept.every((l) => text.split('\n').includes(l))).toBe(true);
    expect(text).toContain(ANSWER_SHAPE);
  });

  it('no cypher tool', async () => {
    const { client } = await inMemoryClient();
    const { tools } = await client.listTools();
    const names = (o: unknown): string[] =>
      o && typeof o === 'object'
        ? Object.entries(o as Record<string, unknown>).flatMap(([k, v]) => [k, ...names(v)])
        : [];
    for (const t of tools) {
      const props = Object.keys((t.inputSchema as { properties?: object }).properties ?? {});
      expect(props).not.toContain('cypher');
      expect(props).not.toContain('query');
      expect(names(t.inputSchema)).not.toContain('cypher');
    }
  });

  it('walk over MCP', async () => {
    const { client } = await inMemoryClient();
    const found = await call(client, 'find', { text: 'MOSSACK FONSECA', goal: 'count shelf entities' });
    expect(found.ok).toBe(true);
    const hit = found.hits.find((h: any) => /MOSSACK/.test(h.name));
    expect(hit).toBeTruthy();
    expect((await call(client, 'focus', { nodeId: hit.nodeId })).ok).toBe(true);
    expect((await call(client, 'hop', { type: 'intermediary_of', dir: 'out' })).ok).toBe(true);
    const ans = await call(client, 'answer', { return: [{ v: 'e1', agg: 'count', as: 'n' }] });
    expect(ans.ok).toBe(true);
    expect(ans.result.rows.length).toBe(1);
    expect(ans.result.cypher).toMatch(/MATCH/);
  });

  it('refuses bad args and unknown tools without throwing', async () => {
    const { client } = await inMemoryClient();
    const r = await call(client, 'focus', { nodeId: 'x' });
    expect(r.ok).toBe(false);
    expect(r.refusal.code).toBe('bad_args');
    const u = await client.callTool({ name: 'run_cypher', arguments: { cypher: 'MATCH (n) RETURN n' } });
    expect(u.isError).toBe(true);
  });

  it('confirm without record is a refusal; reset clears the walk; catalog resource', async () => {
    const { client, session } = await inMemoryClient();
    const c = await call(client, 'confirm', { walkId: 'w_x' });
    expect(c.ok).toBe(false);
    await call(client, 'start', { label: 'Entity' });
    expect(session.state().steps.length).toBe(1);
    const r = await call(client, 'reset');
    expect(r.ok).toBe(true);
    expect(session.state().steps.length).toBe(0);
    const res = await client.readResource({ uri: 'ferrata://catalog' });
    expect(String((res.contents[0] as { text: string }).text)).toMatch(/Entity/);
  });
});

describe('mcp (http)', () => {
  it('sessions isolated, runs endpoint', async () => {
    const h = await startMcp({ engine, catalog, transport: { http: 0 }, record: false });
    try {
      const base = h.url!;
      const open = async (run?: string) => {
        const c = new Client({ name: 't', version: '0' });
        await c.connect(new StreamableHTTPClientTransport(new URL(run ? `${base}/mcp?run=${run}` : `${base}/mcp`)));
        return c;
      };
      const a = await open('abc');
      const b = await open();
      await call(a, 'start', { label: 'Entity' });
      const sb = await call(b, 'look');
      expect(sb.ok).toBe(false); // b has no walk yet
      await call(b, 'start', { label: 'Officer' });
      const la = await call(a, 'look');
      const lb = await call(b, 'look');
      expect(JSON.stringify(la)).not.toEqual(JSON.stringify(lb));

      const miss = await fetch(`${base}/runs/abc`);
      expect(miss.status).toBe(200);
      expect(((await miss.json()) as any).answer).toBeUndefined();

      const ans = await call(a, 'answer', { return: [{ v: 'e0', agg: 'count', as: 'n' }] });
      expect(ans.ok).toBe(true);
      const run = (await (await fetch(`${base}/runs/abc`)).json()) as any;
      expect(run.state.steps.map((s: any) => s.op)).toContain('answer');
      expect(run.answer.rows.length).toBe(1);
      expect((await fetch(`${base}/runs/nope`)).status).toBe(404);
      await a.close();
      await b.close();
    } finally {
      await h.close();
    }
  });
});

describe('mcp recording', () => {
  it('records an answered walk and confirms it', async () => {
    const w = await openFixture();
    const cat = await buildCatalog(w);
    await WalkSession.prepare(w, true);
    const session = new WalkSession({ engine: w, catalog: cat, record: true, runId: 'r1', log: () => {} });
    await session.call('start', { label: 'Entity', goal: 'how many entities' });
    const ans = (await session.call('answer', { return: [{ v: 'e0', agg: 'count', as: 'n' }] })) as any;
    expect(ans.ok).toBe(true);
    expect(ans.walkId).toMatch(/^w_/);
    const rows = await w.query('MATCH (w:Walk {id: $id}) RETURN w.goal AS goal, w.method AS m, w.runId AS r', { id: ans.walkId });
    expect(rows.rows[0]).toMatchObject({ goal: 'how many entities', m: 'ferrata', r: 'r1' });
    expect(((await session.call('confirm', { walkId: ans.walkId })) as any).confirmed).toBe(true);
    await w.close();
  }, 60_000);
});

describe('mcp hardening', () => {
  it('caps answer rows structurally and keeps full node ids for recording', async () => {
    let inflate = false;
    const wrapped: Engine = {
      ...engine,
      profile: undefined,
      query: async (c, p) => {
        const r = await engine.query(c, p);
        return inflate && /RETURN/.test(c) ? { ...r, rows: Array.from({ length: 300 }, (_, i) => ({ ...(r.rows[i % Math.max(1, r.rows.length)] ?? {}), i })) } : r;
      },
    };
    const session = new WalkSession({ engine: wrapped, catalog, record: false });
    await session.call('start', { label: 'Entity' });
    inflate = true;
    const ans = (await session.call('answer', { return: [{ v: 'e0', key: 'name' }] })) as any;
    expect(ans.ok).toBe(true);
    expect(ans.result.rows.length).toBe(50);
    expect(ans.result.rowCount).toBe(300);
    expect(ans.result.truncated).toBe(true);
    expect(ans.result.note).toMatch(/first 50 of 300/);
    expect(JSON.stringify(ans).length).toBeLessThan(21_000);
    expect(session.answer?.rows.length).toBe(50);
  });

  it('turns an engine failure inside a tool into an error result', async () => {
    const boom: Engine = { ...engine, query: () => Promise.reject(new Error('disk on fire')) };
    const session = new WalkSession({ engine: boom, catalog, record: false });
    const server = createMcpServer(session, catalog);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 't', version: '0' });
    await Promise.all([server.connect(a), client.connect(b)]);
    const r = await client.callTool({ name: 'find', arguments: { text: 'MOSSACK' } });
    // either an isError result or a refusal that carries the failure; never a thrown protocol error
    expect(JSON.stringify(r.content)).toMatch(/disk on fire|fail|unavailable|error/i);
    // the session still works afterwards
    expect((await client.listTools()).tools.length).toBe(13);
  });

  it('serializes calls within a session', async () => {
    const order: string[] = [];
    const slow: Engine = {
      ...engine,
      query: async (c, p) => {
        order.push('in');
        await new Promise((r) => setTimeout(r, 15));
        const r = await engine.query(c, p);
        order.push('out');
        return r;
      },
    };
    const s = new WalkSession({ engine: slow, catalog, record: false });
    await Promise.all([s.call('start', { label: 'Entity' }), s.call('start', { label: 'Officer' })]);
    // never two statements in flight
    let depth = 0;
    for (const o of order) {
      depth += o === 'in' ? 1 : -1;
      expect(depth).toBeLessThanOrEqual(1);
    }
  });

  it('http: bad body, duplicate run, cleanup after close, foreign origin', async () => {
    const h = await startMcp({ engine, catalog, transport: { http: 0 }, record: false, log: () => {} });
    try {
      const base = h.url!;
      const bad = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{nope' });
      expect(bad.status).toBe(400);
      const huge = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'x'.repeat(4_100_000) });
      expect(huge.status).toBe(413);
      // The body was not read to its end, so the connection closes: no later request lands in the unread rest.
      expect(huge.headers.get('connection')).toBe('close');

      // An unknown session id is 404 (the client re-initializes); a missing one is 400.
      const list = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
      const json = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
      const stale = { ...json, 'mcp-session-id': 'gone-after-restart' };
      expect((await fetch(`${base}/mcp`, { method: 'POST', headers: stale, body: list })).status).toBe(404);
      expect((await fetch(`${base}/mcp`, { method: 'POST', headers: json, body: list })).status).toBe(400);
      expect((await fetch(`${base}/mcp`, { method: 'GET', headers: stale })).status).toBe(404);
      expect((await fetch(`${base}/mcp`, { method: 'DELETE', headers: stale })).status).toBe(404);
      expect((await fetch(`${base}/mcp`, { method: 'GET' })).status).toBe(400);

      const status = await new Promise<number>((resolve, reject) => {
        const rq = request(`${base}/runs/x`, { headers: { origin: 'https://evil.example' } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
        rq.on('error', reject);
        rq.end();
      });
      expect(status).toBe(403);

      const t1 = new StreamableHTTPClientTransport(new URL(`${base}/mcp?run=dup`));
      const c1 = new Client({ name: 't', version: '0' });
      await c1.connect(t1);
      // the HTTP transport's initialize carries the same instructions
      expect(c1.getInstructions()).toBe(mcpInstructions());
      await call(c1, 'start', { label: 'Entity' });
      const c2 = new Client({ name: 't', version: '0' });
      await expect(c2.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp?run=dup`)))).rejects.toThrow();

      await t1.terminateSession();
      await c1.close();
      const after = (await (await fetch(`${base}/runs/dup`)).json()) as any;
      expect(after.state.steps.length).toBe(1);

      // a finished run id may be reused
      const c3 = new Client({ name: 't', version: '0' });
      await c3.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp?run=dup`)));
      await c3.close();
    } finally {
      await h.close();
    }
  });
});

describe('mcp startup', () => {
  // A full store takes ~30 s to open plus its name index: longer than a client waits for initialize.
  it('answers initialize and lists tools at once while the store is still opening; tool calls wait for it', async () => {
    let release!: () => void;
    const opened = new Promise<void>((r) => (release = r));
    let opens = 0;
    const h = await startMcp({
      open: async () => {
        opens++;
        await opened;
        return { engine, catalog };
      },
      transport: { http: 0 }, record: false, log: () => {}, readyWaitMs: 150,
    });
    try {
      const c = new Client({ name: 't', version: '0' });
      const t0 = performance.now();
      await c.connect(new StreamableHTTPClientTransport(new URL(`${h.url}/mcp`)));
      const { tools } = await c.listTools();
      expect(performance.now() - t0).toBeLessThan(1000);
      expect(tools.length).toBe(13);

      const early = await c.callTool({ name: 'start', arguments: { label: 'Entity' } });
      expect(early.isError).toBe(true);
      expect(JSON.stringify(early.content)).toMatch(/still opening/);

      release();
      expect((await call(c, 'start', { label: 'Entity' })).ok).toBe(true);
      const res = await c.readResource({ uri: 'ferrata://catalog' });
      expect(JSON.stringify(res.contents)).toMatch(/Entity/);
      expect(opens).toBe(1);
      await c.close();
    } finally {
      await h.close();
    }
  });

  it('a store that cannot open is reported on every tool call, and the server keeps answering', async () => {
    const h = await startMcp({
      open: async () => { throw new Error('store is held by another writer; rerun read-only or stop it'); },
      transport: { http: 0 }, record: false, log: () => {}, readyWaitMs: 150,
    });
    try {
      const c = new Client({ name: 't', version: '0' });
      await c.connect(new StreamableHTTPClientTransport(new URL(`${h.url}/mcp`)));
      for (let i = 0; i < 2; i++) {
        const r = await c.callTool({ name: 'look', arguments: {} });
        expect(r.isError).toBe(true);
        expect(JSON.stringify(r.content)).toMatch(/another writer/);
      }
      expect((await c.listTools()).tools.length).toBe(13);
      await c.close();
    } finally {
      await h.close();
    }
  });
});
