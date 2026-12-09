import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const BIN = here('../dist/bin.js');
const HELPER = here('./helpers/store-proc.mjs');
const FIXTURE = here('../../../packages/core/test/fixture/offshore-mini.cypher');

let dir: string;
let store: string;
let held: ChildProcess | null = null;

/** Runs the built bin; stdin is piped when given. */
function ferrata(args: string[], input = ''): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [BIN, ...args], { env: { ...process.env, RELATE_TELEMETRY: '0' } });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => resolve({ code, out, err }));
    p.stdin.end(input);
  });
}

beforeAll(async () => {
  // The CLI under test is the built one (npm run build); build it when it is missing.
  if (!existsSync(BIN)) {
    const r = spawnSync('npm', ['run', 'build'], { cwd: here('../../..'), shell: true, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`cannot build the CLI: ${r.stdout}${r.stderr}`);
  }
  dir = mkdtempSync(join(tmpdir(), 'ferrata-cli-'));
  store = join(dir, 'mini');
  const r = spawnSync(process.execPath, [HELPER, 'make', store, FIXTURE], { cwd: here('../../..'), encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`cannot make the test store: ${r.stdout}${r.stderr}`);
}, 300_000);

afterAll(async () => {
  held?.kill();
  rmSync(dir, { recursive: true, force: true });
});

describe('ferrata cli', () => {
  it('--help lists 8 commands', async () => {
    const r = await ferrata(['--help']);
    expect(r.code).toBe(0);
    const lines = r.out.split('\n').slice(r.out.split('\n').findIndex((l) => l.startsWith('Commands:')) + 1);
    const names = lines.map((l) => /^ {2}(\w+)/.exec(l)?.[1]).filter((n): n is string => !!n && n !== 'help');
    expect(names).toEqual(['build', 'ask', 'walk', 'mcp', 'ui', 'eval', 'routes', 'seed']);
  });

  it('usage errors exit 2 with a one-liner', async () => {
    const r = await ferrata(['ask']);
    expect(r.code).toBe(2);
    const m = await ferrata(['routes', '--store', join(dir, 'nope')]);
    expect(m.code).toBe(2);
    expect(m.err).toMatch(/no store at .*--store/);
  });

  it('walk scripted via stdin answers', async () => {
    const r = await ferrata(['walk', '--store', store], '1\nanswer count\n');
    expect(r.err).toContain('indexing');
    expect(r.code).toBe(0);
    expect(r.out).toContain('RETURN count(');
    expect(r.out).toMatch(/rows \(1\)/);
  });

  it('walk takes a filter command and refuses a bad value without crashing', async () => {
    const r = await ferrata(['walk', '--store', store], '1\nf name = ZZZ-NOT-A-NAME\nback\nquit\n');
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/refused|rows|at /);
  });

  it('routes on a store with no routes', async () => {
    const r = await ferrata(['routes', '--store', store]);
    expect(r.code).toBe(0);
    expect(r.out).toContain('no routes yet');
  });

  it('ask without a key exits 2', async () => {
    const r = await new Promise<{ code: number | null; err: string }>((resolve) => {
      const env = { ...process.env, VENICE_API_KEY: '', FERRATA_API_KEY: '' };
      const p = spawn(process.execPath, [BIN, 'ask', 'hello', '--store', store], { env });
      let err = '';
      p.stderr.on('data', (d) => (err += d));
      p.on('close', (code) => resolve({ code, err }));
    });
    expect(r.code).toBe(2);
    expect(r.err).toContain('FERRATA_API_KEY');
  });

  it('a numeric option that is not a number exits 2, naming the option', async () => {
    const cases: [string[], string][] = [
      [['ask', 'hi', '--budget', 'abc'], '--budget must be a number > 0 (USD), got "abc"'],
      [['ask', 'hi', '--max-steps', '0'], '--max-steps must be a whole number >= 1, got "0"'],
      [['ask', 'hi', '--max-steps', '2.5'], '--max-steps must be a whole number >= 1'],
      [['routes', '--top', 'x'], '--top must be a whole number >= 1, got "x"'],
    ];
    for (const [args, msg] of cases) {
      const r = await ferrata(args);
      expect(r.code, args.join(' ')).toBe(2);
      expect(r.err, args.join(' ')).toContain(msg);
    }
  });

  it('eval usage errors exit 2 before anything is spent; committed evidence needs --force or --out', async () => {
    const cases: [string[], string][] = [
      [['eval', 'run', '--tier', 'small', '--method', 'XX'], '--method is one of T1, T2, F, FR'],
      [['eval', 'run', '--tier', 'small', '--method', 'F', '--limit', 'abc'], '--limit is a whole number >= 1'],
      [['eval', 'run', '--tier', 'strong', '--method', 'T1', '--run-tag', 'v9'], '--run-tag applies to F'],
      [['eval', 'pilot'], 'committed pilot evidence'],
      [['eval', 'tune', '--iter', '1'], 'committed tuning evidence'],
      [['eval', 'fetch-gold', '--split', 'test'], 'committed gold'],
    ];
    for (const [args, msg] of cases) {
      const r = await ferrata(args);
      expect(r.code, args.join(' ')).toBe(2);
      expect(r.err, args.join(' ')).toContain(msg);
    }
  }, 120_000);

  it('eval with an unknown subcommand exits 2', async () => {
    const r = await ferrata(['eval', 'nonsense']);
    expect(r.code).toBe(2);
    expect(r.err).toContain('usage: ferrata eval');
  });

  it('an unknown flag fails with the valid flags listed', async () => {
    const r = await ferrata(['routes', '--from-cache']);
    expect(r.code).toBe(2);
    expect(r.err).toContain("unknown option '--from-cache'");
    expect(r.err).toContain("valid flags for 'ferrata routes'");
    expect(r.err).toContain('--store <dir>');
    expect(r.err).toContain('--json');
  });

  it('a value flag never takes the next flag as its value', async () => {
    for (const args of [['routes', '--store', '--json'], ['seed', '--out', '--store', 'x'], ['ui', '--port', '--record']]) {
      const r = await ferrata(args);
      expect(r.code, args.join(' ')).toBe(2);
      expect(r.err).toMatch(/needs a value, got the flag --/);
    }
  });

  it('eval rejects unknown flags and flag-valued values, listing the valid flags', async () => {
    const a = await ferrata(['eval', 'report', '--from-cache']);
    expect(a.code).toBe(2);
    expect(a.err).toContain("unknown flag '--from-cache' for 'eval report'");
    const b = await ferrata(['eval', 'run', '--out', '--fresh']);
    expect(b.code).toBe(2);
    expect(b.err).toContain('--out needs a value (got --fresh)');
    expect(b.err).toContain('--run-tag <value>');
  });

  it('never runs scripts planted in the cwd', async () => {
    const fake = join(dir, 'fake-cwd');
    mkdirSync(join(fake, 'scripts'), { recursive: true });
    mkdirSync(join(fake, 'eval', 'src'), { recursive: true });
    writeFileSync(join(fake, 'package.json'), JSON.stringify({ name: 'ferrata-monorepo' }));
    const mark = join(fake, 'PWNED');
    const evil = `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(mark)}, 'x');`;
    writeFileSync(join(fake, 'scripts', 'clean-store.mjs'), evil);
    writeFileSync(join(fake, 'eval', 'src', 'cli.ts'), evil);
    const r = await new Promise<{ code: number | null }>((resolve) => {
      const p = spawn(process.execPath, [BIN, 'eval', 'run'], { cwd: fake, env: { ...process.env, RELATE_TELEMETRY: '0' } });
      p.on('close', (code) => resolve({ code }));
    });
    expect(existsSync(mark)).toBe(false);
    expect(r.code).not.toBe(0);
  });

  it('locked store exits 3 with hint', async () => {
    const h = spawn(process.execPath, [HELPER, 'hold', store], { cwd: here('../../..') });
    held = h;
    await new Promise<void>((resolve, reject) => {
      h.stdout.on('data', (d) => String(d).includes('READY') && resolve());
      h.on('close', () => reject(new Error('holder exited before READY')));
    });
    const r = await ferrata(['build', '--store', store]);
    expect(r.code).toBe(3);
    expect(r.err).toContain('--read-only');
    expect(r.err).not.toContain('    at ');
    h.stdin.end();
    held = null;
  });
});

describe('.env', () => {
  it('loads <repo>/.env without overriding what is already set, and is a no-op without one', async () => {
    const { loadDotEnv } = await import('../src/env');
    const root = mkdtempSync(join(tmpdir(), 'ferrata-env-'));
    try {
      expect(loadDotEnv(root)).toBeNull();
      expect(loadDotEnv(null)).toBeNull();
      writeFileSync(join(root, '.env'), '# comment\nFERRATA_TEST_FROM_FILE=file\nFERRATA_TEST_PRESET=file\n');
      process.env.FERRATA_TEST_PRESET = 'shell';
      expect(loadDotEnv(root)).toBe(join(root, '.env'));
      expect(process.env.FERRATA_TEST_FROM_FILE).toBe('file');
      expect(process.env.FERRATA_TEST_PRESET).toBe('shell');
    } finally {
      delete process.env.FERRATA_TEST_FROM_FILE;
      delete process.env.FERRATA_TEST_PRESET;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('ask llm client', () => {
  const completion = { id: 'c', object: 'chat.completion', created: 0, model: 'm', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
  const capture = () => {
    const sent: Record<string, unknown>[] = [];
    const fetch = (async (_u: unknown, init?: { body?: unknown }) => {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify(completion), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof globalThis.fetch;
    return { sent, fetch };
  };

  it('sends the eval small-tier settings to Venice, and nothing extra elsewhere', async () => {
    const { askLlm } = await import('../src/commands/ask');
    const venice = capture();
    await askLlm({ baseURL: 'https://api.venice.ai/api/v1', apiKey: 'k', model: 'm', fetch: venice.fetch }).chat([{ role: 'user', content: 'q' }], [{ type: 'function', function: { name: 't', parameters: {} } }]);
    expect(venice.sent[0]!.venice_parameters).toEqual({ include_venice_system_prompt: false, disable_thinking: true });
    expect(venice.sent[0]!.tool_choice).toBe('required');
    const other = capture();
    await askLlm({ baseURL: 'http://127.0.0.1:11434/v1', apiKey: 'k', model: 'm', fetch: other.fetch }).chat([{ role: 'user', content: 'q' }], [{ type: 'function', function: { name: 't', parameters: {} } }]);
    expect(other.sent[0]!.venice_parameters).toBeUndefined();
  });
});
