import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildCatalog, type Catalog, type Engine } from '@ferrata/core';
import { openFixture } from '../../../packages/core/test/fixture/open';
import { createMcpServer, startMcp } from '../src/mcp/server';
import { WalkSession } from '../src/mcp/session';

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
