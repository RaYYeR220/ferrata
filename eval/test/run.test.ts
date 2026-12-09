import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildCatalog, type Catalog, type Engine } from '@ferrata/core';
import { ANSWER_SHAPE, SYSTEM_PROMPT, type LlmClient, type LlmTurn } from '@ferrata/agent';
import { T1_INSTRUCTION, loadT1Prompt } from '../src/methods/t1';
import { READ_ONLY_REJECTION, T2_SYSTEM } from '../src/methods/t2';
import { openFixture } from '../../packages/core/test/fixture/open';
import { assertNotPinned, openBudget, resultsDir, runEval, runOutputs, validRunTag, type Candidate, type Method } from '../src/run';
import { metrics, writeSummary } from '../src/report';
import { veniceFetch } from '../src/llm';
import { schemaFromCatalog } from '../src/methods/t2';
import { extractCypher } from '../src/methods/common';
import { loadHeadline } from '../src/run';
import type { GoldEntry, Question } from '../src/types';

let ro: Engine;
let cat: Catalog;
let dir: string;
beforeAll(async () => {
  ro = await openFixture({ readOnly: true });
  cat = await buildCatalog(ro);
  dir = mkdtempSync(join(tmpdir(), 'ferrata-eval-'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const Q: Question[] = [
  { id: 'q1', question: 'How many entities are registered in BVI?', cypher: "MATCH (e:Entity {jurisdiction: 'BVI'}) RETURN count(e) AS n" },
  { id: 'q2', question: 'How many intermediaries are there?', cypher: 'MATCH (i:Intermediary) RETURN count(i) AS n' },
];
const gold = (id: string, rows: unknown[][]): GoldEntry => ({ id, status: 'ok', columns: ['n'], rows, ms: 1, fetchedAt: '2026-12-08T00:00:00Z' });
const G: GoldEntry[] = [gold('q1', [[5]]), gold('q2', [[3]])];

type Reply = { text?: string; call?: [string, unknown] } | null;
function fake(script: (i: number, messages: unknown[]) => Reply, usage = { in: 100, out: 20 }, model = 'llama-3.2-3b') {
  const seen: unknown[][] = [];
  const llm: LlmClient = {
    model,
    async chat(messages) {
      seen.push(messages);
      const r = script(seen.length - 1, messages);
      const t: LlmTurn = {
        content: r?.text ?? null,
        toolCalls: r?.call ? [{ id: `c${seen.length}`, name: r.call[0], arguments: JSON.stringify(r.call[1]) }] : [],
        usage,
      };
      return t;
    },
  };
  return { llm, seen };
}
const fenced = (cy: string) => ({ text: 'Here you go:\n```cypher\n' + cy + '\n```' });
const lines = (file: string) => readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Candidate);

const base = (o: { method: Method; llm: LlmClient; out: string; budgetFile?: string; cap?: number; engine?: Engine; questions?: Question[] }) => ({
  tier: 'small' as const,
  method: o.method,
  questions: o.questions ?? Q,
  gold: G,
  engine: o.engine ?? ro,
  catalog: cat,
  llm: o.llm,
  budget: openBudget(o.budgetFile ?? join(dir, `budget-${Math.random()}.json`), o.cap ?? 20),
  out: o.out,
  resume: true,
  record: false,
});

describe('runEval', () => {
  it('runner resumes', async () => {
    const out = join(dir, 'resume.jsonl');
    const a = fake(() => fenced("MATCH (e:Entity) WHERE e.jurisdiction = 'BVI' RETURN count(e)"));
    const first = await runEval(base({ method: 'T1', llm: a.llm, out }));
    expect(first.map((c) => c.qid)).toEqual(['q1', 'q2']);
    expect(first[0]!.correct).toBe(true);
    expect(first[1]!.correct).toBe(false);
    expect(lines(out)).toHaveLength(2);

    const b = fake(() => fenced('MATCH (n) RETURN n'));
    const second = await runEval(base({ method: 'T1', llm: b.llm, out }));
    expect(b.seen).toHaveLength(0);
    expect(second.map((c) => c.qid)).toEqual(['q1', 'q2']);
    expect(lines(out)).toHaveLength(2);
  });

  it('violations recorded for T1', async () => {
    const { llm } = fake(() => fenced('MATCH (c:Company) RETURN c.name'));
    const [c] = await runEval(base({ method: 'T1', llm, out: join(dir, 't1-viol.jsonl'), questions: [Q[0]!] }));
    expect(c!.violations.length).toBeGreaterThan(0);
    expect(c!.violations[0]!.kind).toBe('label');
    expect(c!.cypher).toBe('MATCH (c:Company) RETURN c.name');
  });

  it('budget shared', async () => {
    const budgetFile = join(dir, 'shared-budget.json');
    // llama-3.2-3b: 5000 in + 2000 out = $0.00195 of a $0.002 cap.
    const a = fake(() => fenced("MATCH (e:Entity {jurisdiction: 'BVI'}) RETURN count(e)"), { in: 5000, out: 2000 });
    const first = await runEval(base({ method: 'T1', llm: a.llm, out: join(dir, 'b1.jsonl'), budgetFile, cap: 0.002, questions: [Q[0]!] }));
    expect(first[0]!.error).toBeUndefined();
    expect(first[0]!.usd).toBeCloseTo(0.00195, 8);
    expect(JSON.parse(readFileSync(budgetFile, 'utf8')).spentUsd).toBeCloseTo(0.00195, 8);

    const b = fake(() => fenced("MATCH (e:Entity {jurisdiction: 'BVI'}) RETURN count(e)"), { in: 5000, out: 2000 });
    const second = await runEval(base({ method: 'T1', llm: b.llm, out: join(dir, 'b2.jsonl'), budgetFile, cap: 0.002 }));
    expect(second[0]!.error).toBe('budget');
    expect(b.seen).toHaveLength(0); // refused before paying
    expect(second).toHaveLength(1); // the run stops at the cap
    expect(lines(join(dir, 'b2.jsonl'))[0]!.error).toBe('budget');
  });

  it('budget lines are retried on resume', async () => {
    const out = join(dir, 'retry.jsonl');
    writeFileSync(out, JSON.stringify({ qid: 'q1', method: 'T1', error: 'budget' }) + '\n');
    const { llm, seen } = fake(() => fenced("MATCH (e:Entity {jurisdiction: 'BVI'}) RETURN count(e)"));
    const r = await runEval(base({ method: 'T1', llm, out, questions: [Q[0]!] }));
    expect(seen).toHaveLength(1);
    expect(r[0]!.correct).toBe(true);
    expect(lines(out)).toHaveLength(1);
  });

  it('invalid query recorded as exec error', async () => {
    const { llm } = fake(() => fenced('MATCH (e:Entity RETURN e'));
    const [c] = await runEval(base({ method: 'T1', llm, out: join(dir, 'invalid.jsonl'), questions: [Q[0]!] }));
    expect(c!.error).toMatch(/^exec: /);
    expect(c!.correct).toBe(false);
  });

  it('T2 answers with the fenced query, else the last successful read_cypher', async () => {
    const a = fake((i) =>
      i === 0 ? { call: ['get_schema', {}] }
      : i === 1 ? { call: ['read_cypher', { statement: 'MATCH (e:Entity) RETURN count(e) AS n' }] }
      : i === 2 ? { call: ['read_cypher', { statement: "MATCH (e:Entity) WHERE e.jurisdiction = 'BVI' RETURN count(e) AS n" }] }
      : i === 3 ? { call: ['read_cypher', { statement: 'MATCH (e:Entity RETURN e' }] }
      : { text: 'The answer is 5.' },
    );
    const [c] = await runEval(base({ method: 'T2', llm: a.llm, out: join(dir, 't2a.jsonl'), questions: [Q[0]!] }));
    expect(c!.cypher).toBe("MATCH (e:Entity) WHERE e.jurisdiction = 'BVI' RETURN count(e) AS n");
    expect(c!.correct).toBe(true);
    expect(c!.calls).toBe(5);
    expect(c!.trace).toMatchObject([{ tool: 'get_schema', ok: true }, { tool: 'read_cypher', ok: true, rows: 1 }, { ok: true }, { ok: false }]);
    // the schema tool result reached the model
    expect(JSON.stringify(a.seen[1])).toContain('intermediary_of');

    const b = fake((i) => (i === 0 ? { call: ['read_cypher', { statement: 'MATCH (i:Intermediary) RETURN i.name' }] } : fenced('MATCH (i:Intermediary) RETURN count(i)')));
    const [d] = await runEval(base({ method: 'T2', llm: b.llm, out: join(dir, 't2b.jsonl'), questions: [Q[1]!] }));
    expect(d!.cypher).toBe('MATCH (i:Intermediary) RETURN count(i)');
    expect(d!.correct).toBe(true);
  });

  it('T2 read_cypher refuses writes, GQL INSERT included', async () => {
    const writes = ['INSERT (:X {a: 1})', 'MATCH (i:Intermediary) INSERT (i)-[:R]->(:Y)', 'MATCH (i) DETACH DELETE i', 'MATCH (i) ' + String.fromCharCode(92) + 'u0053ET i.x = 1'];
    const { llm } = fake((i) => (i < writes.length ? { call: ['read_cypher', { statement: writes[i]! }] } : { text: 'done' }));
    const [c] = await runEval(base({ method: 'T2', llm, out: join(dir, 't2write.jsonl'), questions: [Q[1]!] }));
    expect(c!.trace).toEqual(writes.map((statement) => ({ tool: 'read_cypher', statement, ok: false, error: READ_ONLY_REJECTION })));
  });

  it('resume refuses a results file of another method or model', async () => {
    const out = join(dir, 'resume-other.jsonl');
    const { llm } = fake(() => ({ text: 'done' }));
    await runEval(base({ method: 'T2', llm, out, questions: [Q[1]!] }));
    await expect(runEval(base({ method: 'T1', llm, out, questions: [Q[1]!] }))).rejects.toThrow(/holds T2 llama-3.2-3b lines; this run is T1 llama-3.2-3b/);
    const other = fake(() => ({ text: 'done' }), undefined, 'qwen-4-35b-a3b');
    await expect(runEval(base({ method: 'T2', llm: other.llm, out, questions: [Q[1]!] }))).rejects.toThrow(/--fresh/);
    // the same method and model resumes
    expect(await runEval(base({ method: 'T2', llm, out, questions: [Q[1]!] }))).toHaveLength(1);
  });

  it('T2 stops after 6 tool calls', async () => {
    const { llm, seen } = fake(() => ({ call: ['read_cypher', { statement: 'MATCH (i:Intermediary) RETURN count(i) AS n' }] }));
    const [c] = await runEval(base({ method: 'T2', llm, out: join(dir, 't2cap.jsonl'), questions: [Q[1]!] }));
    expect(seen).toHaveLength(7); // 6 tool turns + 1 final turn
    expect(c!.cypher).toBe('MATCH (i:Intermediary) RETURN count(i) AS n');
    expect(c!.correct).toBe(true);
    // read_cypher output is capped at 50 rows
    const { llm: l2, seen: s2 } = fake((i) => (i === 0 ? { call: ['read_cypher', { statement: 'UNWIND range(1, 200) AS x RETURN x' }] } : { text: 'done' }));
    await runEval(base({ method: 'T2', llm: l2, out: join(dir, 't2rows.jsonl'), questions: [Q[1]!] }));
    const toolMsg = (s2[1] as { role: string; content: string }[]).find((m) => m.role === 'tool')!;
    const shown = JSON.parse(toolMsg.content) as { rows: unknown[]; rowCount: number };
    expect(shown.rows.length).toBe(50);
    expect(shown.rowCount).toBe(200);
  });

  it('F candidate is the compiled answer, grounded, scored and recorded', async () => {
    const rw = await openFixture();
    const rwCat = await buildCatalog(rw);
    const script: [string, unknown][] = [
      ['find', { text: 'MOSSACK FONSECA & CO.', label: 'Intermediary' }],
      ['focus', { nodeId: 3001 }],
      ['hop', { type: 'intermediary_of', dir: 'out' }],
      ['filter', { key: 'jurisdiction', op: '=', value: 'BVI' }],
      ['filter', { key: 'status', op: '=', value: 'Shelf company' }],
      ['answer', { return: [{ v: 'e1', agg: 'count' }] }],
    ];
    const { llm } = fake((i) => ({ call: script[i]! }));
    const q: Question = { id: 'q3', question: 'How many BVI shelf companies did Mossack Fonseca (Panama) set up?', cypher: 'RETURN 3 AS n' };
    const out = join(dir, 'f.jsonl');
    const [c] = await runEval({
      ...base({ method: 'F', llm, out, engine: rw, questions: [q] }),
      catalog: rwCat,
      gold: [gold('q3', [[3]])],
      record: true,
      embed: async () => undefined,
    });
    expect(c!.outcome).toBe('answered');
    expect(c!.cypher).toMatch(/MATCH/);
    expect(c!.violations).toEqual([]);
    expect(c!.correct).toBe(true);
    expect(c!.walkId).toMatch(/^w_/);
    expect(c!.trace).toHaveLength(6);
    expect(c!.trace![5]).toMatchObject({ op: 'answer', ok: true });
    const w = await rw.query('MATCH (w:Walk {questionId: $q}) RETURN w.outcome AS o, w.model AS m', { q: 'q3' });
    expect(w.rows).toEqual([{ o: 'answered', m: 'llama-3.2-3b' }]);
    // a run tag gives each recorded walk its own runId
    const { llm: l2 } = fake((i) => ({ call: script[i]! }));
    await runEval({
      ...base({ method: 'F', llm: l2, out: join(dir, 'f-tag.jsonl'), engine: rw, questions: [{ ...q, id: 'q3b' }] }),
      catalog: rwCat, gold: [gold('q3b', [[3]])], record: true, embed: async () => undefined, runTag: 'v2',
    });
    const t = await rw.query('MATCH (w:Walk {questionId: $q}) RETURN w.runId AS r', { q: 'q3b' });
    expect(t.rows).toEqual([{ r: 'eval-small-F-v2.q3b' }]);
  });

  it('record needs a writable engine', async () => {
    const { llm } = fake(() => null);
    await expect(runEval({ ...base({ method: 'F', llm, out: join(dir, 'ro.jsonl') }), record: true })).rejects.toThrow(/writable/);
  });
});

describe('extractCypher', () => {
  it('takes the last fenced block, a four-backtick fence, or a bare query', () => {
    expect(extractCypher('a\n```cypher\nMATCH (a) RETURN a\n```\nb\n```\nMATCH (b) RETURN b\n```')).toBe('MATCH (b) RETURN b');
    expect(extractCypher('````cypher\nRETURN 1\n````')).toBe('RETURN 1');
    expect(extractCypher('MATCH (n) RETURN count(n)')).toBe('MATCH (n) RETURN count(n)');
    expect(extractCypher('```python\nprint(1)\n```')).toBeNull();
    expect(extractCypher('The answer is 5.')).toBeNull();
    expect(extractCypher(null)).toBeNull();
  });
});

describe('answer shape (R2)', () => {
  it('the same sentence ends the T1 instruction, the T2 system prompt and the agent system prompt', () => {
    expect(ANSWER_SHAPE).toMatch(/^Return whole nodes when the question asks for entities/);
    expect(T1_INSTRUCTION.endsWith(ANSWER_SHAPE)).toBe(true);
    expect(T2_SYSTEM.endsWith(ANSWER_SHAPE)).toBe(true);
    expect(SYSTEM_PROMPT.includes(ANSWER_SHAPE)).toBe(true);
    expect(loadT1Prompt()).toContain(ANSWER_SHAPE);
  });
});

describe('get_schema', () => {
  it('has the Relate MCP shape', () => {
    const s = schemaFromCatalog(cat) as Record<string, { type: string; count: number; properties: Record<string, { type: string }>; relationships?: Record<string, { direction: string; labels: string[] }> }>;
    expect(s.Entity!.type).toBe('node');
    expect(s.Entity!.count).toBe(10);
    expect(s.Entity!.properties.jurisdiction).toEqual({ type: 'String' });
    expect(s.Entity!.properties.node_id).toEqual({ type: 'Integer' });
    expect(s.Intermediary!.relationships!.intermediary_of).toMatchObject({ direction: 'out', labels: ['Entity'] });
  });
});

describe('veniceFetch', () => {
  it('drops an empty tool list and turns off Venice extras', async () => {
    let sent: Record<string, unknown> = {};
    const inner = (async (_u: unknown, init?: { body?: unknown }) => {
      sent = JSON.parse(String(init?.body));
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    await veniceFetch(inner)('https://x/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'm', tools: [], tool_choice: 'required', messages: [] }) });
    expect(sent.tools).toBeUndefined();
    expect(sent.tool_choice).toBeUndefined();
    expect(sent.venice_parameters).toEqual({ include_venice_system_prompt: false, disable_thinking: true });
  });

  it('retries 429 and gateway errors but not other failures', async () => {
    let n = 0;
    const inner = (async () => new Response('{}', { status: [429, 502, 200][n++] })) as typeof fetch;
    const r = await veniceFetch(inner, { backoffMs: 1 })('https://x', { method: 'POST', body: '{}' });
    expect(r.status).toBe(200);
    expect(n).toBe(3);
    let m = 0;
    const bad = (async () => (m++, new Response('{}', { status: 500 }))) as typeof fetch;
    expect((await veniceFetch(bad, { backoffMs: 1 })('https://x', { method: 'POST', body: '{}' })).status).toBe(500);
    expect(m).toBe(1);
  });
});

describe('writeSummary', () => {
  it('an unverifiable question leaves the denominator even when its line says no_candidate', () => {
    const line = (qid: string, reason: string, correct = false) => ({ qid, reason, correct, violations: [], rows: [], calls: 1, tokensIn: 0, tokensOut: 0, usd: 0, ms: 1 }) as unknown as Candidate;
    const cs = [line('a', 'match', true), line('b', 'mismatch'), line('u', 'no_candidate')];
    const set = new Set(['a', 'b', 'u']);
    expect(metrics(cs, set)).toMatchObject({ unverifiable: 0, scored: 3, correct: 1 });
    expect(metrics(cs, set, new Set(['u']))).toMatchObject({ unverifiable: 1, scored: 2, correct: 1, accuracy: 0.5 });
  });

  it('reports headline and gold-ok sets with a separate tie-order count', async () => {
    const res = join(dir, 'results');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(res, { recursive: true });
    const head = loadHeadline('test');
    const ids = [...head].slice(0, 3);
    const cand = (qid: string, extra: Partial<Candidate>): Candidate => ({
      qid, method: 'T1', tier: 'small', model: 'llama-3.2-3b', cypher: 'MATCH (e:Entity) RETURN e', columns: [], rows: [],
      calls: 1, tokensIn: 100, tokensOut: 10, usd: 0.001, ms: 50, violations: [], correct: false, reason: 'mismatch', ...extra,
    });
    const rows = [
      cand(ids[0]!, { correct: true, reason: 'match' }),
      cand(ids[1]!, { correct: true, reason: 'match_tie_order' }),
      cand(ids[2]!, { violations: [{ kind: 'label', token: 'Company', detail: 'x' }], error: 'exec: boom' }),
    ];
    writeFileSync(join(res, 'small-T1.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    writeFileSync(join(res, 'small-T1.v2.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    writeFileSync(join(res, 'small-T1.v3.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    writeFileSync(join(res, 'small-T1.v2.r2.jsonl'), [rows[0]!].map((r) => JSON.stringify(r)).join('\n') + '\n');
    writeFileSync(join(res, 'small-T1-repeat.jsonl'), [rows[0]!, { ...rows[1]!, correct: false, reason: 'mismatch' }].map((r) => JSON.stringify(r)).join('\n') + '\n');
    // the file a tagged repeat run writes (runOutputs) is the one the report pairs with the tagged run
    writeFileSync(runOutputs('T1', true, undefined, 'v3').test.replace(resultsDir(), res), [rows[0]!].map((r) => JSON.stringify(r)).join('\n') + '\n');
    await writeSummary(res);
    expect(existsSync(join(res, 'summary.json'))).toBe(true);
    const s = JSON.parse(readFileSync(join(res, 'summary.json'), 'utf8'));
    const h = s.results['small-T1'].headline;
    expect(h.n).toBe(3);
    expect(h.correct).toBe(2);
    expect(h.accuracy).toBeCloseTo(2 / 3);
    expect(h.matchTieOrder).toBe(1);
    expect(h.hallucinated).toBe(1);
    expect(h.invalid).toBe(1);
    expect(h.missing).toBe(head.size - 3);
    expect(s.results['small-T1'].goldOk.n).toBe(3);
    expect(s.variance['small-T1'].agreement).toBeCloseTo(0.5);
    // a `.v2` run is its own entry, and its `.r2` repeat is compared with it
    expect(s.results['small-T1.v2'].headline.correct).toBe(2);
    expect(s.variance['small-T1.v2.r2'].agreement).toBe(1);
    expect(s.results['small-T1.v3'].headline.correct).toBe(2);
    expect(s.variance['small-T1.v3']).toMatchObject({ common: 1, agreement: 1 });
  });

  it('is byte-identical when regenerated from the same results, dated by the newest result line', async () => {
    const res = join(dir, 'results-deterministic');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(res, { recursive: true });
    const [a, b] = [...loadHeadline('test')];
    const line = (qid: string, at: string) => JSON.stringify({
      qid, method: 'F', tier: 'small', model: 'm', cypher: null, columns: [], rows: [], calls: 1, tokensIn: 1, tokensOut: 1,
      usd: 0, ms: 1, violations: [], correct: false, reason: 'no_candidate', at,
    });
    writeFileSync(join(res, 'small-F.jsonl'), `${line(a!, '2026-12-08T14:02:54.018Z')}\n${line(b!, '2026-12-08T15:01:38.111Z')}\n`);
    await writeSummary(res);
    const first = readFileSync(join(res, 'summary.json'), 'utf8');
    await new Promise((r) => setTimeout(r, 15));
    await writeSummary(res);
    expect(readFileSync(join(res, 'summary.json'), 'utf8')).toBe(first);
    expect(JSON.parse(first).generatedAt).toBe('2026-12-08T15:01:38.111Z');
  });
});

describe('run tags and pinned files', () => {
  it('rejects empty, flag-like and unsafe tags; accepts letters, digits, - and _', () => {
    expect(validRunTag(undefined)).toBeUndefined();
    expect(validRunTag('v2')).toBe('v2');
    expect(validRunTag('v2_a-b')).toBe('v2_a-b');
    for (const bad of ['', '--record', '--', 'a.b', 'a/b', 'a b', 'v2\n']) expect(() => validRunTag(bad)).toThrow(/--run-tag/);
  });

  it('a tag moves the default output files, with a train file the report reads as train-sample', async () => {
    expect(runOutputs('F', false, undefined, 'v2')).toEqual({ test: join(resultsDir(), 'small-F.v2.jsonl'), train: join(resultsDir(), 'small-F.v2-train.jsonl') });
    expect(runOutputs('FR', false, undefined, 'v2').train).toBe(join(resultsDir(), 'small-FR.v2-train.jsonl'));
    expect(runOutputs('F', false, undefined, 'v2').test).not.toBe(runOutputs('F', false).test);
    // the report treats `small-FR-train` and `small-FR.v2-train` as train-sample runs
    const res = join(dir, 'results-train');
    mkdirSync(res, { recursive: true });
    const line = JSON.stringify({ qid: 'x', method: 'FR', tier: 'small', model: 'm', cypher: null, columns: [], rows: [], calls: 1, tokensIn: 1, tokensOut: 1, usd: 0, ms: 1, violations: [], correct: false, reason: 'no_candidate', at: '2026-12-08T15:01:38.111Z' });
    writeFileSync(join(res, 'small-FR-train.jsonl'), line + '\n');
    writeFileSync(join(res, 'small-FR.v2-train.jsonl'), line + '\n');
    await writeSummary(res);
    const s = JSON.parse(readFileSync(join(res, 'summary.json'), 'utf8'));
    expect(s.results['small-FR-train'].split).toBe('train-sample');
    expect(s.results['small-FR.v2-train'].split).toBe('train-sample');
  });

  it('refuses to write a file pinned in facts.json', () => {
    const facts = join(dir, 'scripts', 'facts.json');
    mkdirSync(dirname(facts), { recursive: true });
    writeFileSync(facts, JSON.stringify({ eval: { pins: { 'eval/results/small-F.v2.jsonl': 'abc' } } }));
    const pinned = join(dir, 'eval', 'results', 'small-F.v2.jsonl');
    expect(() => assertNotPinned([pinned], facts)).toThrow(/pinned/);
    expect(() => assertNotPinned([join(dir, 'eval', 'results', 'small-F.v2.r2.jsonl')], facts)).not.toThrow();
    // the strong tier's output ignores --run-tag, so its hint names --out only
    expect(() => assertNotPinned([pinned], facts, 'pass --out <file> to write another file')).toThrow(/pinned in scripts\/facts.json: pass --out <file> to write another file$/);
  });
});

describe('runOutputs', () => {
  it('writes the committed runs by default and a scratch file with --out, never both', () => {
    expect(runOutputs('F', false)).toEqual({ test: join(resultsDir(), 'small-F.jsonl'), train: join(resultsDir(), 'small-FR-train.jsonl') });
    expect(runOutputs('T1', true).test).toBe(join(resultsDir(), 'small-T1-repeat.jsonl'));
    const out = runOutputs('FR', false, join(dir, 'scratch', 'fr.jsonl'));
    expect(out).toEqual({ test: join(dir, 'scratch', 'fr.jsonl'), train: join(dir, 'scratch', 'fr-train.jsonl') });
    expect(runOutputs('F', false, 'rerun/f.jsonl').test).toBe(join(process.cwd(), 'rerun', 'f.jsonl'));
  });
});
