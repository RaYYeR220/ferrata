import { beforeAll, describe, expect, it } from 'vitest';
import { buildCatalog, Cursor, type Catalog, type Engine } from '@ferrata/core';
import { openFixture } from '../../core/test/fixture/open';
import { Budget, cursorTools, openAiCompatible, runFerrata, type LlmClient, type LlmTurn } from '../src';

let engine: Engine;
let cat: Catalog;
beforeAll(async () => {
  engine = await openFixture({ readOnly: true });
  cat = await buildCatalog(engine);
});

type Call = [name: string, args: unknown];
const turn = (c: Call | null, usage = { in: 10, out: 5 }): LlmTurn => ({
  content: null,
  toolCalls: c ? [{ id: 'c', name: c[0], arguments: typeof c[1] === 'string' ? c[1] : JSON.stringify(c[1]) }] : [],
  usage,
});

function fake(script: (i: number) => Call | null, model = 'llama-3.2-3b', usage?: { in: number; out: number }) {
  const seen: unknown[][] = [];
  const llm: LlmClient = {
    model,
    async chat(messages) {
      seen.push(messages);
      return turn(script(seen.length - 1), usage);
    },
  };
  return { llm, seen };
}
const size = (m: unknown[]) => JSON.stringify(m).length;
const userText = (m: unknown[]) => (m[1] as { content: string }).content;

describe('runFerrata', () => {
  it('answers via tools', async () => {
    const script: Call[] = [
      ['find', { text: 'MOSSACK FONSECA & CO.', label: 'Intermediary' }],
      ['focus', { nodeId: 3001 }],
      ['hop', { type: 'intermediary_of', dir: 'out' }],
      ['filter', { key: 'jurisdiction', op: '=', value: 'BVI' }],
      ['answer', { return: [{ v: 'e1', key: 'name' }] }],
    ];
    const { llm } = fake((i) => script[i] ?? null);
    const budget = new Budget(1, { 'llama-3.2-3b': { in: 0.15, out: 0.6 } });
    const r = await runFerrata({ cursor: new Cursor(engine, cat), llm, goal: 'BVI entities of Mossack Panama', budget });
    expect(r.outcome).toBe('answered');
    expect(r.answer!.rows.length).toBeGreaterThan(0);
    expect(r.calls).toBe(5);
    expect(r.tokensIn).toBe(50);
    expect(r.usd).toBeGreaterThan(0);
  });

  it('context does not grow', async () => {
    const script: Call[] = [
      ['start', { label: 'Entity' }],
      ['filter', { key: 'jurisdiction', op: '=', value: 'BVI' }],
      ['look', {}],
      ['filter', { key: 'status', op: '=', value: 'Shelf company' }],
      ['look', {}],
      ['look', {}],
      ['look', {}],
      ['look', {}],
      ['look', {}],
      ['look', {}],
    ];
    const { llm, seen } = fake((i) => script[i] ?? ['look', {}]);
    await runFerrata({ cursor: new Cursor(engine, cat), llm, goal: 'g', maxSteps: 10 });
    expect(seen.length).toBe(10);
    expect(size(seen[7]!)).toBeLessThanOrEqual(1.5 * size(seen[1]!));
    for (const m of seen) expect(m.length).toBe(2);
  });

  it('bad args become refusal', async () => {
    const { llm, seen } = fake((i) => (i === 0 ? ['filter', {}] : i === 1 ? ['filter', '{nope'] : null));
    const r = await runFerrata({ cursor: new Cursor(engine, cat), llm, goal: 'g' });
    expect(userText(seen[1]!)).toContain('bad_args');
    expect(userText(seen[2]!)).toContain('bad_args');
    expect(r.outcome).toBe('gave_up');
  });

  it('step cap', async () => {
    const { llm } = fake(() => ['look', {}]);
    const r = await runFerrata({ cursor: new Cursor(engine, cat), llm, goal: 'g' });
    expect(r.outcome).toBe('step_cap');
    expect(r.calls).toBe(20);
  });

  it('budget aborts', async () => {
    const { llm } = fake(() => ['look', {}], 'llama-3.2-3b', { in: 5000, out: 500 });
    const budget = new Budget(0.0001, { 'llama-3.2-3b': { in: 0.15, out: 0.6 } });
    const r = await runFerrata({ cursor: new Cursor(engine, cat), llm, goal: 'g', budget });
    expect(r.outcome).toBe('error');
    expect(r.error).toMatch(/budget/);
  });

  it('only the first tool call runs and the rest are noted', async () => {
    let n = 0;
    const seen: unknown[][] = [];
    const llm: LlmClient = {
      model: 'm',
      async chat(messages) {
        seen.push(messages);
        n++;
        return n === 1
          ? { content: null, usage: { in: 1, out: 1 }, toolCalls: [{ id: 'a', name: 'find', arguments: '{"text":"BRIEN"}' }, { id: 'b', name: 'back', arguments: '{}' }] }
          : { content: null, toolCalls: [], usage: { in: 1, out: 1 } };
      },
    };
    await runFerrata({ cursor: new Cursor(engine, cat), llm, goal: 'g' });
    expect(userText(seen[1]!)).toMatch(/ignored/);
  });

  it('exposes no tool that takes query text, routes only on request', () => {
    const names = (t: unknown[]) => t.map((x) => (x as { function: { name: string } }).function.name);
    expect(names(cursorTools())).toEqual(['find', 'start', 'focus', 'look', 'filter', 'hop', 'filter_rel', 'back', 'connect', 'answer']);
    expect(names(cursorTools({ routes: true }))).toContain('routes');
    expect(JSON.stringify(cursorTools())).not.toMatch(/cypher/i);
  });
});

describe('robustness', () => {
  const mk = () => new Cursor(engine, cat);

  it('an exhausted budget makes zero further calls, across runs', async () => {
    const budget = new Budget(0.01, { m: { in: 100, out: 100 } });
    let n = 0;
    const llm: LlmClient = { model: 'm', async chat() { n++; return turn(['look', {}], { in: 1000, out: 100 }); } };
    const first = await runFerrata({ cursor: mk(), llm, goal: 'g', budget });
    expect(first.outcome).toBe('error');
    const before = n;
    for (let i = 0; i < 3; i++) {
      const r = await runFerrata({ cursor: mk(), llm, goal: 'g', budget });
      expect(r.outcome).toBe('error');
      expect(r.calls).toBe(0);
    }
    expect(n).toBe(before);
  });

  it('usd counts the call that tripped the cap', async () => {
    const budget = new Budget(0.003, { m: { in: 1, out: 1 } });
    const { llm } = fake(() => ['look', {}], 'm', { in: 5000, out: 100 });
    const r = await runFerrata({ cursor: mk(), llm, goal: 'g', budget });
    expect(r.outcome).toBe('error');
    expect(r.usd).toBeCloseTo(0.0051, 8);
  });

  it('an llm that throws gives outcome error', async () => {
    for (const msg of ['400 bad request', '503 unavailable', 'Request timed out.']) {
      const llm: LlmClient = { model: 'm', chat: () => Promise.reject(new Error(msg)) };
      const r = await runFerrata({ cursor: mk(), llm, goal: 'g' });
      expect(r.outcome).toBe('error');
      expect(r.error).toBe(msg);
    }
  });

  it('a cursor that throws gives outcome error', async () => {
    const c = mk();
    c.find = () => Promise.reject(new Error('engine down'));
    const { llm } = fake(() => ['find', { text: 'x' }]);
    const r = await runFerrata({ cursor: c, llm, goal: 'g' });
    expect(r.outcome).toBe('error');
    expect(r.error).toBe('engine down');
    const c2 = mk();
    c2.state = () => { throw new Error('state broke'); };
    const r2 = await runFerrata({ cursor: c2, llm, goal: 'g' });
    expect(r2.outcome).toBe('error');
    expect(r2.state.steps).toEqual([]);
  });

  it('a huge tool result reaches the model as valid JSON within budget', async () => {
    const c = mk();
    c.find = (() => Promise.resolve({ ok: true, hits: Array.from({ length: 500 }, (_, i) => ({ nodeId: i, label: 'Entity', name: 'name ' + i, degree: i, props: {} })) })) as unknown as typeof c.find;
    const { llm, seen } = fake((i) => (i === 0 ? ['find', { text: 'x' }] : null));
    await runFerrata({ cursor: c, llm, goal: 'g', maxSteps: 3 });
    const last = userText(seen[1]!).split('Last result:\n')[1]!;
    const json = last.slice(last.indexOf(': ') + 2);
    expect(json.length).toBeLessThanOrEqual(6500);
    const parsed = JSON.parse(json);
    expect(parsed.truncated).toBe(true);
    expect(parsed.hits.length).toBeGreaterThan(0);
  });

  it('context stays bounded over 20 refused steps with huge args', async () => {
    const big = 'x'.repeat(3000);
    const { llm, seen } = fake(() => ['filter', { key: big, op: '=', value: big }]);
    await runFerrata({ cursor: mk(), llm, goal: 'g', maxSteps: 20 });
    expect(seen.length).toBe(20);
    expect(size(seen[19]!)).toBeLessThan(2 * size(seen[1]!) + 3000);
    expect(size(seen[19]!)).toBeLessThan(15000);
  });

  it('inherited names and bad operators are bad_args', async () => {
    const { llm, seen } = fake((i) => (i === 0 ? ['constructor', {}] : i === 1 ? ['filter', { key: 'a', op: 'LIKE', value: 1 }] : i === 2 ? ['answer', { return: [{ v: 'e1', agg: 'median' }] }] : null));
    await runFerrata({ cursor: mk(), llm, goal: 'g' });
    for (const k of [1, 2, 3]) expect(userText(seen[k]!)).toContain('bad_args');
  });

  const jsonFetch = (body: unknown): typeof fetch => async () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  const completion = (extra: object) => ({ id: 'x', object: 'chat.completion', created: 1, model: 'm', choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'c', type: 'function', function: { name: 'look', arguments: '{}' } }] } }], ...extra });

  it('missing usage is estimated, not free', async () => {
    const llm = openAiCompatible({ apiKey: 'k', model: 'm', fetch: jsonFetch(completion({})) });
    const t = await llm.chat([{ role: 'user', content: 'x'.repeat(400) }], []);
    expect(t.usage.in).toBeGreaterThanOrEqual(100);
    expect(t.usage.out).toBeGreaterThan(0);
  });

  it('a hung request times out', async () => {
    const hang: typeof fetch = (_u, init) => new Promise((_, rej) => init?.signal?.addEventListener('abort', () => rej(new Error('aborted'))));
    const llm = openAiCompatible({ apiKey: 'k', model: 'm', timeoutMs: 50, fetch: hang });
    const r = await runFerrata({ cursor: mk(), llm, goal: 'g' });
    expect(r.outcome).toBe('error');
  });

  it('an abort signal stops the call', async () => {
    const hang: typeof fetch = (_u, init) => new Promise((_, rej) => init?.signal?.addEventListener('abort', () => rej(new Error('aborted'))));
    const llm = openAiCompatible({ apiKey: 'k', model: 'm', fetch: hang });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    const r = await runFerrata({ cursor: mk(), llm, goal: 'g', signal: ac.signal });
    expect(r.outcome).toBe('error');
  });
});

describe.skipIf(process.env.FERRATA_LIVE !== '1' || !process.env.VENICE_API_KEY)('live smoke', () => {
  it('answers one question on the fixture', async () => {
    const { openAiCompatible } = await import('../src');
    const llm = openAiCompatible({ baseURL: 'https://api.venice.ai/api/v1', apiKey: process.env.VENICE_API_KEY!, model: 'qwen-4-35b-a3b' });
    const r = await runFerrata({ cursor: new Cursor(engine, cat), llm, goal: 'How many BVI shelf companies did MOSSACK FONSECA & CO. (Panama) set up?', budget: new Budget(0.05) });
    expect(['answered', 'step_cap', 'gave_up']).toContain(r.outcome);
  });
});

import { capAnswer, capLists, checkArgs } from '../src/args';

describe('shared args and caps', () => {
  it('checkArgs flags bad calls and accepts good ones', () => {
    expect(checkArgs('focus', { nodeId: 'x' })).toMatch(/nodeId/);
    expect(checkArgs('focus', { nodeId: 3 })).toBeNull();
    expect(checkArgs('filter', { key: 'a', op: 'LIKE', value: 1 })).toMatch(/op/);
    expect(checkArgs('connect', { from: 1, to: 2, maxHops: 'x' })).toMatch(/maxHops/);
    expect(checkArgs('nope', {})).toBe('unknown tool');
  });
  it('capAnswer keeps valid JSON and reports the total', () => {
    const rows = Array.from({ length: 200 }, (_, i) => ({ i, s: 'x'.repeat(500) }));
    const c = capAnswer({ cypher: 'MATCH', params: {}, columns: ['i'], rows }, { rows: 50, chars: 5000 });
    expect(c.rowCount).toBe(200);
    expect(c.rows.length).toBeLessThan(50);
    expect(JSON.stringify(c).length).toBeLessThanOrEqual(5000);
    expect(c.truncated).toBe(true);
    const small = capAnswer({ rows: [{ a: 1 }] });
    expect(small.truncated).toBeUndefined();
  });
  it('capLists shortens lists and stays parseable', () => {
    const out = capLists({ ok: true, hits: Array.from({ length: 400 }, (_, i) => ({ i, n: 'name' + i })) }, 3000) as any;
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(3000);
    expect(out.truncated).toBe(true);
  });
});
