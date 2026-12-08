import { beforeAll, describe, expect, it } from 'vitest';
import { buildCatalog, Cursor, type Catalog, type Engine } from '@ferrata/core';
import { openFixture } from '../../core/test/fixture/open';
import { Budget, cursorTools, runFerrata, type LlmClient, type LlmTurn } from '../src';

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

describe.skipIf(process.env.FERRATA_LIVE !== '1' || !process.env.VENICE_API_KEY)('live smoke', () => {
  it('answers one question on the fixture', async () => {
    const { openAiCompatible } = await import('../src');
    const llm = openAiCompatible({ baseURL: 'https://api.venice.ai/api/v1', apiKey: process.env.VENICE_API_KEY!, model: 'qwen-4-35b-a3b' });
    const r = await runFerrata({ cursor: new Cursor(engine, cat), llm, goal: 'How many BVI shelf companies did MOSSACK FONSECA & CO. (Panama) set up?', budget: new Budget(0.05) });
    expect(['answered', 'step_cap', 'gave_up']).toContain(r.outcome);
  });
});
