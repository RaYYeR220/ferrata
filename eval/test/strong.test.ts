import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildCatalog, type Catalog, type Engine } from '@ferrata/core';
import { renderState, SYSTEM_PROMPT } from '@ferrata/agent';
import { openFixture } from '../../packages/core/test/fixture/open';
import { MCP_DROPPED, mcpInstructions, toolDefs } from '../../apps/cli/src/mcp/session';
import { evalRoot } from '../src/questions';
import { loadT1Prompt, t1Prompt } from '../src/methods/t1';
import { LIMIT_REACHED, T2_SYSTEM } from '../src/methods/t2';
import type { Candidate } from '../src/run';
import type { GoldEntry, Question } from '../src/types';
import {
  allowedTools,
  assembleRaw,
  claudeArgs,
  claudeEnv,
  hiddenTools,
  ISOLATION_ENV,
  mcpConfigFor,
  parseClaudeOutput,
  runStrong,
  startGateway,
  strongCall,
  strongCwd,
  strongPrompt,
  strongRunId,
  waitForRam,
  ledgerNodes,
  type ArmSession,
  type ClaudeRunner,
  type StrongMethod,
} from '../src/strong';

const REPO = join(evalRoot, '..');

let ro: Engine;
let cat: Catalog;
let dir: string;
beforeAll(async () => {
  ro = await openFixture({ readOnly: true });
  cat = await buildCatalog(ro);
  dir = mkdtempSync(join(tmpdir(), 'ferrata-strong-'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const Q: Question[] = [
  { id: 'q1', question: 'How many entities are registered in BVI?', cypher: "MATCH (e:Entity {jurisdiction: 'BVI'}) RETURN count(e) AS n" },
  { id: 'q2', question: 'How many intermediaries are there?', cypher: 'MATCH (i:Intermediary) RETURN count(i) AS n' },
];
const gold = (id: string, rows: unknown[][]): GoldEntry => ({ id, status: 'ok', columns: ['n'], rows, ms: 1, fetchedAt: '2026-12-08T00:00:00Z' });
const G: GoldEntry[] = [gold('q1', [[5]]), gold('q2', [[3]])];
const lines = (file: string) => readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Candidate);

/** A `claude -p --output-format json` result line. */
const result = (text: string, o: { isError?: boolean; subtype?: string; turns?: number; status?: number | null; terminal?: string } = {}) =>
  JSON.stringify({
    type: 'result',
    subtype: o.subtype ?? 'success',
    is_error: o.isError ?? false,
    num_turns: o.turns ?? 1,
    result: text,
    stop_reason: 'end_turn',
    terminal_reason: o.terminal ?? 'completed',
    api_error_status: o.status ?? null,
    usage: { input_tokens: 3, cache_creation_input_tokens: 700, cache_read_input_tokens: 300, output_tokens: 40 },
    modelUsage: { 'claude-sonnet-5-5': { inputTokens: 3, outputTokens: 40 } },
  });
const fenced = (cy: string) => 'Here it is:\n```cypher\n' + cy + '\n```';

/** A fake `claude` that answers by question text; records each call. */
function fakeClaude(answer: (prompt: string, args: string[]) => { stdout: string; code?: number }) {
  const calls: { args: string[]; cwd: string; stdin: string; env: Record<string, string> }[] = [];
  const run: ClaudeRunner = async (c) => {
    calls.push(c);
    const a = answer(c.stdin, c.args);
    return { stdout: a.stdout, stderr: '', code: a.code ?? 0, ms: 5, timedOut: false };
  };
  return { run, calls };
}

const scorer = async () => ({ engine: ro, catalog: cat, close: async () => undefined });
const cwdFor = (m: string) => strongCwd(join(dir, 'cwd'), m);

describe('arg builder', () => {
  const flagValue = (args: string[], flag: string) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };

  it('isolates every arm: no settings, hooks, slash commands, sessions or built-in tools', () => {
    for (const method of ['T1', 'T2', 'F'] as StrongMethod[]) {
      const args = claudeArgs({ method, system: 'S', mcpConfig: method === 'T1' ? undefined : mcpConfigFor(method, 'q1') });
      expect(args[0]).toBe('-p');
      expect(flagValue(args, '--model')).toBe('sonnet');
      expect(flagValue(args, '--output-format')).toBe('json');
      expect(flagValue(args, '--setting-sources')).toBe('project');
      expect(JSON.parse(flagValue(args, '--settings')!)).toEqual({ disableAllHooks: true });
      expect(args).toContain('--disable-slash-commands');
      expect(args).toContain('--strict-mcp-config');
      expect(args).toContain('--no-session-persistence');
      expect(flagValue(args, '--permission-mode')).toBe('dontAsk');
      expect(flagValue(args, '--tools')).toBe('');
      expect(flagValue(args, '--system-prompt')).toBe('S');
      // no positional prompt: it goes on stdin, so no variadic flag can swallow it
      expect(args).not.toContain('--bare');
    }
  });

  it('gives each arm exactly its own tools', () => {
    expect(allowedTools('T1')).toEqual([]);
    expect(allowedTools('T2')).toEqual(['mcp__relate__get_schema', 'mcp__relate__read_cypher']);
    const f = allowedTools('F');
    expect(f).toEqual(['find', 'start', 'focus', 'look', 'filter', 'hop', 'filter_rel', 'back', 'connect', 'answer'].map((t) => `mcp__ferrata__${t}`));
    // every Ferrata MCP tool is either offered (the small tier's F set) or hidden
    const all = toolDefs().map((t) => `mcp__ferrata__${t.name}`).sort();
    expect([...f, ...hiddenTools('F')].sort()).toEqual(all);
    expect(hiddenTools('F')).toEqual(['mcp__ferrata__routes', 'mcp__ferrata__confirm', 'mcp__ferrata__reset']);

    const t1 = claudeArgs({ method: 'T1', system: '' });
    expect(t1).not.toContain('--mcp-config');
    expect(t1).not.toContain('--allowedTools');
    expect(t1).not.toContain('--max-turns');

    const t2 = claudeArgs({ method: 'T2', system: T2_SYSTEM, mcpConfig: mcpConfigFor('T2', 'q1') });
    expect(t2[t2.indexOf('--allowedTools') + 1]).toBe('mcp__relate__get_schema,mcp__relate__read_cypher');
    expect(t2).not.toContain('--disallowedTools');
    expect(t2[t2.indexOf('--max-turns') + 1]).toBe('10');

    const fa = claudeArgs({ method: 'F', system: SYSTEM_PROMPT, mcpConfig: mcpConfigFor('F', 'q1') });
    expect(fa[fa.indexOf('--disallowedTools') + 1]).toBe('mcp__ferrata__routes,mcp__ferrata__confirm,mcp__ferrata__reset');
    expect(fa[fa.indexOf('--max-turns') + 1]).toBe('25');
  });

  it('points each arm at its one MCP server, tagged with the question', () => {
    const t2 = JSON.parse(mcpConfigFor('T2', 'q 1/x'));
    expect(Object.keys(t2.mcpServers)).toEqual(['relate']);
    expect(t2.mcpServers.relate).toEqual({ type: 'http', url: 'http://127.0.0.1:17475/mcp?run=q%201%2Fx' });
    const f = JSON.parse(mcpConfigFor('F', 'q1'));
    expect(f.mcpServers).toEqual({ ferrata: { type: 'http', url: 'http://127.0.0.1:17476/mcp?run=q1' } });
    // F's run tag becomes the recorded walk's runId: the strong tier's walks stay apart from the small tier's
    expect(strongRunId('instance_id_1')).toBe('eval-strong-F.instance_id_1');
    // --run-tag names a later run's walks apart in the same store (as the small tier's eval-small-F-<tag>.<qid>)
    expect(strongRunId('instance_id_1', 'v2')).toBe('eval-strong-F-v2.instance_id_1');
    expect(JSON.parse(mcpConfigFor('F', strongRunId('q1'))).mcpServers.ferrata.url).toBe('http://127.0.0.1:17476/mcp?run=eval-strong-F.q1');
    // the committed templates are what the arms load
    expect(readFileSync(join(evalRoot, 'mcp', 'relate.json'), 'utf8')).toContain('{run}');
    expect(readFileSync(join(evalRoot, 'mcp', 'ferrata.json'), 'utf8')).toContain('{run}');
  });

  it('runs with a clean environment: an allowlist plus the isolation switches; no parent session, no ANTHROPIC_*', () => {
    const env = claudeEnv({
      PATH: '/bin', USERPROFILE: 'C:/u', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'x', CLAUDE_EFFORT: 'xhigh',
      CLAUDE_CODE_MESSAGING_TOKEN: 't', ANTHROPIC_API_KEY: 'sk-x', ANTHROPIC_AUTH_TOKEN: 'y',
      ANTHROPIC_BASE_URL: 'http://proxy', ANTHROPIC_MODEL: 'opus', VENICE_API_KEY: 'v', MY_PROJECT_VAR: '1',
      SystemRoot: 'C:/Windows', HTTPS_PROXY: 'http://corp:8080', CLAUDE_CONFIG_DIR: 'C:/u/.claude-alt',
    });
    expect(Object.keys(env).sort()).toEqual(['CLAUDE_CONFIG_DIR', 'HTTPS_PROXY', 'PATH', 'SystemRoot', 'USERPROFILE', ...Object.keys(ISOLATION_ENV)].sort());
    for (const k of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL', 'VENICE_API_KEY', 'MY_PROJECT_VAR']) expect(env[k]).toBeUndefined();
    for (const [k, v] of Object.entries(ISOLATION_ENV)) expect(env[k]).toBe(v);
    expect(env.CLAUDE_CODE_DISABLE_CLAUDE_MDS).toBe('1');
    expect(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1');
    expect(env.PATH).toBe('/bin');
    expect(env.USERPROFILE).toBe('C:/u');
    for (const k of ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_EFFORT', 'CLAUDE_CODE_MESSAGING_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']) {
      expect(env[k]).toBeUndefined();
    }
  });

  it('runs from a clean empty directory outside the repo', () => {
    expect(() => strongCwd(join(REPO, 'eval', '.cache', 'strong-cwd'), 'T1')).toThrow(/outside the repo/);
    const d = strongCwd(join(dir, 'cwd-a'), 'T1');
    expect(d).toBe(join(dir, 'cwd-a', 'T1'));
    expect(existsSync(d)).toBe(true);
    writeFileSync(join(d, 'CLAUDE.md'), 'leak');
    expect(() => strongCwd(join(dir, 'cwd-a'), 'T1')).toThrow(/not empty/);

    const call = strongCall({ method: 'T1', question: Q[0]!, cwd: strongCwd(join(dir, 'cwd-b'), 'T1'), t1Template: '{question}' });
    expect(call.cwd.startsWith(REPO)).toBe(false);
  });
});

describe('prompts', () => {
  it('reuses the small tier prompts verbatim', () => {
    const template = loadT1Prompt();
    expect(strongPrompt('T1', 'Q?', template)).toEqual({ system: '', user: t1Prompt(template, 'Q?') });
    expect(strongPrompt('T2', 'Q?')).toEqual({ system: T2_SYSTEM, user: 'Q?' });
    const f = strongPrompt('F', 'Q?');
    // F's guidance is the agent's SYSTEM_PROMPT served by Ferrata's MCP server as its instructions (mcpInstructions),
    // as any client gets it; the arm adds no system prompt of its own
    expect(f.system).toBe('');
    expect(mcpInstructions()).toBe(SYSTEM_PROMPT.replace(`\n\n${MCP_DROPPED.line}\n`, '\n').replace(` ${MCP_DROPPED.sentence}`, ''));
    expect(f.user).toBe(`Goal: Q?\n\n${renderState({ goal: 'Q?', steps: [], pattern: null, cypher: null, frontier: null })}\n\nLast result:\nNothing yet. Make your first step.`);
  });

  it('sends the user prompt on stdin and the system prompt as a flag', () => {
    const call = strongCall({ method: 'T2', question: Q[0]!, cwd: cwdFor('T2') });
    expect(call.stdin).toBe(Q[0]!.question);
    expect(call.args[call.args.indexOf('--system-prompt') + 1]).toBe(T2_SYSTEM);
    expect(call.args).not.toContain(Q[0]!.question);
  });
});

describe('output parsing', () => {
  it('reads the reply, the tokens and the model', () => {
    const o = parseClaudeOutput(result(fenced('MATCH (n) RETURN n'), { turns: 3 }), '', 0);
    expect(o.text).toContain('MATCH (n) RETURN n');
    expect(o.isError).toBe(false);
    expect(o.turns).toBe(3);
    expect(o.tokensIn).toBe(1003);
    expect(o.tokensOut).toBe(40);
    expect(o.model).toBe('claude-sonnet-5-5');
    expect(o.limit).toBe(false);
    expect(o.transient).toBe(false);
  });

  it('takes the last ```cypher block of the final reply', () => {
    const text = 'First try:\n```cypher\nMATCH (a) RETURN a\n```\nBetter:\n```cypher\nMATCH (b:Entity) RETURN b\n```\nDone.';
    const o = parseClaudeOutput(result(text), '', 0);
    expect(assembleRaw('T1', Q[0]!, o).cypher).toBe('MATCH (b:Entity) RETURN b');
    expect(assembleRaw('T2', Q[0]!, o, { calls: [] }).cypher).toBe('MATCH (b:Entity) RETURN b');
    expect(assembleRaw('T1', Q[0]!, parseClaudeOutput(result('I cannot tell.'), '', 0)).cypher).toBeNull();
  });

  it('flags a usage or rate limit, so the run stops instead of recording the question', () => {
    for (const out of [
      result("You've hit your usage limit · resets 6pm", { isError: true }),
      result('API Error: 429 rate_limit_error', { isError: true, status: 429 }),
      result('Claude AI usage limit reached|1796814000', { isError: true }),
    ]) {
      const o = parseClaudeOutput(out, '', 1);
      expect(o.limit).toBe(true);
    }
    expect(parseClaudeOutput('', 'Claude AI usage limit reached|1796814000', 1).limit).toBe(true);
  });

  it('flags a login or auth failure, so the run stops instead of recording the question', () => {
    for (const out of [
      result('Invalid API key · Please run /login', { isError: true }),
      result('API Error: 401 {"type":"error","error":{"type":"authentication_error"}}', { isError: true, status: 401 }),
      result('API Error: 403 forbidden', { isError: true, status: 403 }),
    ]) {
      const o = parseClaudeOutput(out, '', 1);
      expect([o.auth, o.limit, o.transient]).toEqual([true, false, false]);
    }
    expect(parseClaudeOutput('', 'Not logged in · Please run /login', 1).auth).toBe(true);
    expect(parseClaudeOutput(result(fenced('MATCH (n) RETURN n')), '', 0).auth).toBe(false);
  });

  it('tells transient failures, the turn cap and model errors apart', () => {
    const t = parseClaudeOutput(result('API Error: 529 overloaded_error', { isError: true, status: 529 }), '', 1);
    expect([t.transient, t.limit]).toEqual([true, false]);
    expect(parseClaudeOutput('', 'spawn ECONNRESET', 1).transient).toBe(true);
    expect(parseClaudeOutput('not json', '', null).transient).toBe(true);

    const cap = parseClaudeOutput(result('', { isError: true, subtype: 'error_max_turns', terminal: 'max_turns', turns: 11 }), '', 1);
    expect([cap.maxTurns, cap.limit, cap.transient]).toEqual([true, false, false]);
    expect(assembleRaw('T1', Q[0]!, cap).error).toBeUndefined();

    const refusal = parseClaudeOutput(result("API Error: safeguards flagged this message", { isError: true, terminal: 'api_error' }), '', 1);
    expect([refusal.limit, refusal.transient]).toEqual([false, false]);
    expect(assembleRaw('T1', Q[0]!, refusal).error).toMatch(/^llm: API Error: safeguards/);
  });
});

describe('arms', () => {
  it('T2 answers with the fenced query, else the last successful read_cypher', () => {
    const calls = [
      { tool: 'get_schema', ok: true },
      { tool: 'read_cypher', args: { statement: 'MATCH (e:Entity) RETURN count(e) AS n' }, ok: true, rows: 1 },
      { tool: 'read_cypher', args: { statement: 'MATCH (e:Entity RETURN e' }, ok: false, error: 'syntax error' },
    ];
    const plain = parseClaudeOutput(result('There are 5.', { turns: 4 }), '', 0);
    const r = assembleRaw('T2', Q[0]!, plain, { calls });
    expect(r.cypher).toBe('MATCH (e:Entity) RETURN count(e) AS n');
    expect(r.toolCalls).toBe(3);
    expect(r.trace).toEqual([
      { tool: 'get_schema', ok: true },
      { tool: 'read_cypher', statement: 'MATCH (e:Entity) RETURN count(e) AS n', ok: true, rows: 1 },
      { tool: 'read_cypher', statement: 'MATCH (e:Entity RETURN e', ok: false, error: 'syntax error' },
    ]);
    expect(assembleRaw('T2', Q[0]!, parseClaudeOutput(result(fenced('MATCH (x) RETURN x')), '', 0), { calls }).cypher).toBe('MATCH (x) RETURN x');
  });

  it("F takes the walk's answer from the server; no answer at the cap is step_cap", () => {
    const steps = [
      { i: 0, op: 'start', args: { label: 'Intermediary' }, ok: true, frontier: 3, ms: 2 },
      { i: 1, op: 'answer', args: { return: [{ v: 'i0', agg: 'count' }] }, ok: true, frontier: 3, ms: 1 },
    ];
    const walk = {
      state: { goal: 'g', steps, pattern: null, cypher: null, frontier: 3 },
      answer: { cypher: 'MATCH (i0:Intermediary) RETURN count(i0) AS n', params: {}, columns: ['n'], rows: [{ n: 3 }], rowCount: 1 },
    };
    const ok = assembleRaw('F', Q[1]!, parseClaudeOutput(result('There are 3.', { turns: 3 }), '', 0), { calls: [{ tool: 'start' }, { tool: 'answer' }], walk });
    expect(ok.outcome).toBe('answered');
    expect(ok.cypher).toBe('MATCH (i0:Intermediary) RETURN count(i0) AS n');
    expect(ok.steps).toBe(2);
    expect(ok.trace).toEqual([
      { op: 'start', args: { label: 'Intermediary' }, ok: true, frontier: 3, ms: 2 },
      { op: 'answer', args: { return: [{ v: 'i0', agg: 'count' }] }, ok: true, frontier: 3, ms: 1 },
    ]);

    const noAnswer = { state: { ...walk.state, steps: steps.slice(0, 1) } };
    const capped = Array.from({ length: 21 }, (_, i) => ({ tool: 'look', refused: i >= 20 }));
    const atCap = assembleRaw('F', Q[1]!, parseClaudeOutput(result('Out of steps.'), '', 0), { calls: capped, walk: noAnswer });
    expect([atCap.outcome, atCap.cypher]).toEqual(['step_cap', null]);
    const gaveUp = assembleRaw('F', Q[1]!, parseClaudeOutput(result('No idea.'), '', 0), { calls: [{ tool: 'look' }], walk: noAnswer });
    expect(gaveUp.outcome).toBe('gave_up');
  });
});

describe('gateway', () => {
  let upstream: Server;
  let upPort = 0;
  let hits = 0;
  beforeAll(async () => {
    upstream = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        hits++;
        const msg = JSON.parse(body) as { id: number; method: string; params?: { name: string; arguments?: { statement?: string } } };
        const bad = msg.params?.arguments?.statement?.includes('BAD');
        const text = bad ? 'Error: syntax error' : JSON.stringify({ columns: ['n'], rows: [{ n: 1 }, { n: 2 }], url: req.url });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text }], ...(bad ? { isError: true } : {}) } }));
      });
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
    upPort = (upstream.address() as { port: number }).port;
  });
  afterAll(() => new Promise<void>((r) => upstream.close(() => r())));

  const call = (url: string, id: number, name: string, args: Record<string, unknown> = {}) =>
    fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
    }).then((r) => r.json() as Promise<{ id: number; result: { content: { text: string }[]; isError?: boolean } }>);

  it('counts tool calls per question and answers the ones past the cap itself', async () => {
    const gw = await startGateway({ port: 0, upstream: `http://127.0.0.1:${upPort}`, cap: 2, capText: LIMIT_REACHED });
    try {
      hits = 0;
      const a = `${gw.url}/mcp?run=a`;
      const r1 = await call(a, 1, 'read_cypher', { statement: 'MATCH (n) RETURN n' });
      expect(JSON.parse(r1.result.content[0]!.text).rows).toHaveLength(2);
      await call(a, 2, 'read_cypher', { statement: 'BAD' });
      const r3 = await call(a, 3, 'read_cypher', { statement: 'MATCH (n) RETURN n' });
      expect(r3.id).toBe(3);
      expect(r3.result.isError).toBe(true);
      expect(r3.result.content[0]!.text).toBe(LIMIT_REACHED);
      expect(hits).toBe(2);
      // another question has its own count
      await call(`${gw.url}/mcp?run=b`, 1, 'get_schema');
      expect(hits).toBe(3);

      expect(gw.calls('a')).toEqual([
        { tool: 'read_cypher', args: { statement: 'MATCH (n) RETURN n' }, ok: true, rows: 2 },
        { tool: 'read_cypher', args: { statement: 'BAD' }, ok: false, error: 'Error: syntax error' },
        { tool: 'read_cypher', args: { statement: 'MATCH (n) RETURN n' }, refused: true },
      ]);
      expect(gw.calls('b')).toEqual([{ tool: 'get_schema', args: {}, ok: true, rows: 2 }]);
      expect(gw.calls('nope')).toEqual([]);
    } finally {
      await gw.close();
    }
  });

  it('refuses batched tool calls (each counted, none sent on)', async () => {
    const gw = await startGateway({ port: 0, upstream: `http://127.0.0.1:${upPort}`, cap: 5, capText: 'x' });
    try {
      hits = 0;
      const batch = [1, 2].map((id) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'read_cypher', arguments: { statement: `MATCH (n) RETURN ${id}` } } }));
      const r = await fetch(`${gw.url}/mcp?run=a`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(batch) });
      const body = (await r.json()) as { id: number; error?: { message: string } }[];
      expect(body.map((m) => m.id)).toEqual([1, 2]);
      expect(body.every((m) => /batched/.test(m.error?.message ?? ''))).toBe(true);
      expect(hits).toBe(0);
      expect(gw.calls('a').map((c) => [c.tool, c.refused, c.error])).toEqual([
        ['read_cypher', true, 'batched tool calls are not supported'],
        ['read_cypher', true, 'batched tool calls are not supported'],
      ]);
    } finally {
      await gw.close();
    }
  });

  it('can drop the query string before forwarding', async () => {
    const gw = await startGateway({ port: 0, upstream: `http://127.0.0.1:${upPort}`, cap: 5, capText: 'x', forwardQuery: false });
    try {
      const r = await call(`${gw.url}/mcp?run=a`, 1, 'read_cypher', { statement: 'MATCH (n) RETURN n' });
      expect(JSON.parse(r.result.content[0]!.text).url).toBe('/mcp');
    } finally {
      await gw.close();
    }
  });
});

describe('runStrong', () => {
  const answers = (prompt: string) => {
    if (prompt.includes('BVI')) return { stdout: result(fenced("MATCH (e:Entity) WHERE e.jurisdiction = 'BVI' RETURN count(e) AS n")) };
    return { stdout: result(fenced('MATCH (i:Intermediary) RETURN count(i) AS n')) };
  };

  it('generates, scores like the small tier, and resumes without calling claude again', async () => {
    const out = join(dir, 'strong-T1.jsonl');
    const rawOut = join(dir, 'strong-T1.gen.jsonl');
    const a = fakeClaude(answers);
    const first = await runStrong({
      method: 'T1', questions: Q, gold: G, concurrency: 3, out, rawOut, resume: true, cwd: cwdFor('T1'), claude: a.run,
      t1Template: '{question}', openScorer: scorer,
    });
    expect(a.calls).toHaveLength(2);
    expect(first.map((c) => c.qid)).toEqual(['q1', 'q2']);
    expect(first.map((c) => c.correct)).toEqual([true, true]);
    const c = first[0]!;
    expect([c.tier, c.method, c.model, c.usd, c.costNote, c.calls, c.tokensIn, c.tokensOut]).toEqual(['strong', 'T1', 'claude-sonnet-5-5', 0, 'subscription', 1, 1003, 40]);
    expect(c.violations).toEqual([]);
    expect(lines(out)).toHaveLength(2);
    expect(lines(rawOut)).toHaveLength(2);

    const b = fakeClaude(answers);
    const second = await runStrong({
      method: 'T1', questions: Q, gold: G, concurrency: 3, out, rawOut, resume: true, cwd: cwdFor('T1'), claude: b.run,
      t1Template: '{question}', openScorer: scorer,
    });
    expect(b.calls).toHaveLength(0);
    expect(second.map((x) => x.correct)).toEqual([true, true]);
    expect(lines(out)).toHaveLength(2);

    // generated but not scored yet (e.g. the scorer could not open): scored from the saved replies, no new claude call
    writeFileSync(out, '');
    const d = fakeClaude(answers);
    const third = await runStrong({
      method: 'T1', questions: Q, gold: G, concurrency: 1, out, rawOut, resume: true, cwd: cwdFor('T1'), claude: d.run,
      t1Template: '{question}', openScorer: scorer,
    });
    expect(d.calls).toHaveLength(0);
    expect(third.map((x) => x.correct)).toEqual([true, true]);
  });

  it('stops at a usage limit and leaves the question for the resume', async () => {
    const out = join(dir, 'limit-T1.jsonl');
    const rawOut = join(dir, 'limit-T1.gen.jsonl');
    const a = fakeClaude((p) => (p.includes('BVI') ? answers(p) : { stdout: result("You've hit your usage limit · resets 6pm", { isError: true }), code: 1 }));
    const first = await runStrong({
      method: 'T1', questions: Q, gold: G, concurrency: 1, out, rawOut, resume: true, cwd: cwdFor('T1'), claude: a.run,
      t1Template: '{question}', openScorer: scorer,
    });
    expect(first.stopped).toBe('limit');
    expect(first.map((c) => c.qid)).toEqual(['q1']);
    expect(lines(out).map((c) => c.qid)).toEqual(['q1']);

    const b = fakeClaude(answers);
    const second = await runStrong({
      method: 'T1', questions: Q, gold: G, concurrency: 1, out, rawOut, resume: true, cwd: cwdFor('T1'), claude: b.run,
      t1Template: '{question}', openScorer: scorer,
    });
    expect(b.calls).toHaveLength(1);
    expect(b.calls[0]!.stdin).toContain('intermediaries');
    expect(second.stopped).toBeUndefined();
    expect(second.map((c) => c.qid)).toEqual(['q1', 'q2']);
  });

  it('stops at a login failure and leaves the question for the resume', async () => {
    const out = join(dir, 'auth-T1.jsonl');
    const a = fakeClaude(() => ({ stdout: result('Invalid API key · Please run /login', { isError: true }), code: 1 }));
    const r = await runStrong({
      method: 'T1', questions: Q, gold: G, concurrency: 1, out, rawOut: join(dir, 'auth-T1.gen.jsonl'), resume: true, cwd: cwdFor('T1'),
      claude: a.run, t1Template: '{question}', openScorer: scorer,
    });
    expect(r.stopped).toBe('auth');
    expect(a.calls).toHaveLength(1);
    expect(r).toHaveLength(0);
  });

  it('T2 / F: a session whose tools never reached the server is an infrastructure failure, not an attempt', async () => {
    const out = join(dir, 'infra-T2.jsonl');
    const rawOut = join(dir, 'infra-T2.gen.jsonl');
    const arm = async (): Promise<ArmSession> => ({ mcpConfig: (qid) => mcpConfigFor('T2', qid), observe: async () => ({ calls: [] }), close: async () => undefined });
    const a = fakeClaude(() => ({ stdout: result(fenced('MATCH (i:Intermediary) RETURN count(i) AS n')) }));
    const r = await runStrong({
      method: 'T2', questions: Q, gold: G, concurrency: 1, out, rawOut, resume: true, cwd: cwdFor('T2'), claude: a.run, startArm: arm, openScorer: scorer,
    });
    expect(r.stopped).toBe('infra');
    expect(a.calls).toHaveLength(1);
    expect(existsSync(rawOut) ? readFileSync(rawOut, 'utf8').trim() : '').toBe('');
    expect(r).toHaveLength(0);
  });

  it('T1 / T2 refuse a store that holds recorded walks, before any claude call', async () => {
    const rw = await openFixture();
    await rw.query("CREATE (:Walk {id: 'w1', goal: 'How many entities are registered in BVI?', cypher: 'MATCH (e:Entity) RETURN e'})");
    const dirty = async () => ({ engine: rw, catalog: cat, close: async () => undefined });
    expect(await ledgerNodes(rw)).toBe(1);
    expect(await ledgerNodes(ro)).toBe(0);
    for (const method of ['T1', 'T2'] as const) {
      const a = fakeClaude(answers);
      const arm = async (): Promise<ArmSession> => ({ mcpConfig: (qid) => mcpConfigFor('T2', qid), observe: async () => ({ calls: [{ tool: 'get_schema', ok: true }] }), close: async () => undefined });
      await expect(
        runStrong({
          method, questions: Q, gold: G, concurrency: 1, out: join(dir, `dirty-${method}.jsonl`), rawOut: join(dir, `dirty-${method}.gen.jsonl`), resume: true,
          cwd: cwdFor(method), claude: a.run, t1Template: '{question}', startArm: method === 'T2' ? arm : undefined, openScorer: dirty,
        }),
      ).rejects.toThrow(/recorded walks/);
      expect(a.calls).toHaveLength(0);
    }
    await rw.close();
  });

  it('stamps every line with the Claude Code version', async () => {
    const out = join(dir, 'ver-T1.jsonl');
    const rawOut = join(dir, 'ver-T1.gen.jsonl');
    const c = await runStrong({
      method: 'T1', questions: Q, gold: G, concurrency: 2, out, rawOut, resume: true, cwd: cwdFor('T1'), claude: fakeClaude(answers).run,
      t1Template: '{question}', openScorer: scorer, claudeVersion: '2.1.339 (Claude Code)',
    });
    expect(c.map((x) => x.claudeVersion)).toEqual(['2.1.339 (Claude Code)', '2.1.339 (Claude Code)']);
    expect(lines(rawOut).map((x) => (x as unknown as { claudeVersion: string }).claudeVersion)).toEqual(['2.1.339 (Claude Code)', '2.1.339 (Claude Code)']);
  });

  it('--fresh starts over', async () => {
    const out = join(dir, 'fresh-T1.jsonl');
    const rawOut = join(dir, 'fresh-T1.gen.jsonl');
    const o = { method: 'T1' as const, questions: Q, gold: G, concurrency: 2, out, rawOut, cwd: cwdFor('T1'), t1Template: '{question}', openScorer: scorer };
    await runStrong({ ...o, resume: true, claude: fakeClaude(answers).run });
    const again = fakeClaude(answers);
    await runStrong({ ...o, resume: false, claude: again.run });
    expect(again.calls).toHaveLength(2);
    expect(lines(out)).toHaveLength(2);
    expect(lines(rawOut)).toHaveLength(2);
  });

  it('starts the arm once for the questions it generates and asks it what the server saw', async () => {
    const out = join(dir, 'strong-T2.jsonl');
    const rawOut = join(dir, 'strong-T2.gen.jsonl');
    let started = 0;
    let closed = 0;
    const arm = async (): Promise<ArmSession> => {
      started++;
      return {
        mcpConfig: (qid) => mcpConfigFor('T2', qid),
        observe: async (qid) => ({
          calls: [{ tool: 'read_cypher', args: { statement: qid === 'q1' ? "MATCH (e:Entity) WHERE e.jurisdiction = 'BVI' RETURN count(e) AS n" : 'MATCH (i:Intermediary) RETURN count(i) AS n' }, ok: true, rows: 1 }],
        }),
        close: async () => void closed++,
      };
    };
    const a = fakeClaude(() => ({ stdout: result('The count is in the last query.', { turns: 3 }) }));
    const cands = await runStrong({
      method: 'T2', questions: Q, gold: G, concurrency: 3, out, rawOut, resume: true, cwd: cwdFor('T2'), claude: a.run, startArm: arm, openScorer: scorer,
    });
    expect([started, closed]).toEqual([1, 1]);
    expect(a.calls.every((c) => c.args.includes('--mcp-config'))).toBe(true);
    expect(cands.map((c) => [c.correct, c.toolCalls])).toEqual([[true, 1], [true, 1]]);
    // nothing left to generate: the arm (and its store) is not started again
    await runStrong({ method: 'T2', questions: Q, gold: G, concurrency: 3, out, rawOut, resume: true, cwd: cwdFor('T2'), claude: a.run, startArm: arm, openScorer: scorer });
    expect(started).toBe(1);
  });
});

describe('waitForRam', () => {
  it('waits for free memory, then gives up after the bound', async () => {
    let free = 5e9;
    const slept: number[] = [];
    const sleep = async (ms: number) => {
      slept.push(ms);
      free += 2e9;
    };
    const r = await waitForRam(9e9, { free: () => free, sleep, pollMs: 1000, maxWaitMs: 10_000, log: () => undefined });
    expect(r.waitedMs).toBe(2000);
    await expect(waitForRam(99e9, { free: () => 1, sleep: async () => undefined, pollMs: 1000, maxWaitMs: 3000, log: () => undefined })).rejects.toThrow(/free RAM/);
  });
});

