// The strong tier: the same three methods and prompts as the small tier, run by Claude Code headless (`claude -p`,
// model sonnet) instead of the Venice API. Only the transport differs:
//   T1  no tools at all; the T1 prompt on stdin.
//   T2  Relate's own MCP server (`relate serve --mcp`, read-only) as the only tools: get_schema and read_cypher.
//   F   Ferrata's MCP server as the only tools: the small tier's cursor tools (routes, confirm and reset hidden).
// Claude Code reaches T2's and F's server through a small gateway (startGateway) that counts tool calls per
// question and answers the ones past the small tier's cap itself (T2: 6 tool calls, F: 20 cursor steps), so the caps
// hold without touching either server. Each question runs as its own `claude -p` from a clean, empty directory
// outside the repo, with user/project settings, hooks, CLAUDE.md, memory, slash commands and built-in tools off.
//
// A run has two phases, so at most one process holds the store at a time (the full store takes ~7-8 GB):
//   generate  claude -p per question (concurrency 3) -> one line per question in the generation file;
//   score     the store is opened once and every generated query is checked, run and scored exactly as the
//             small tier's (scoreCandidate) -> eval/results/strong-<method>.jsonl.
// Both phases resume. A usage or rate limit stops the run; the question it hit is left for the resume.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import { freemem } from 'node:os';
import { basename, dirname, join, relative, resolve, isAbsolute } from 'node:path';
import { cursorTools, renderState } from '@ferrata/agent';
import { memoEngine } from './exec';
import type { Catalog, Engine, WalkState } from '@ferrata/core';
import { extractCypher } from './methods/common';
import { loadT1Prompt, t1Prompt } from './methods/t1';
import { LIMIT_REACHED, T2_MAX_TOOL_CALLS, T2_SYSTEM } from './methods/t2';
import { evalRoot } from './questions';
import { readCandidates, scoreCandidate, type Candidate } from './run';
import type { GoldEntry, Question } from './types';

export type StrongMethod = 'T1' | 'T2' | 'F';
export const STRONG_METHODS: readonly StrongMethod[] = ['T1', 'T2', 'F'];

/** `--model`: Claude Code's alias for the current Sonnet; each candidate records the model id the run reports. */
export const STRONG_MODEL = 'sonnet';
/** `--effort`: pinned to Claude Code's default for Sonnet in print mode, so a later default cannot change the runs. */
export const STRONG_EFFORT = 'medium';
/** F's step cap, as the small tier's runFerrata default. */
export const F_MAX_STEPS = 20;
/** Tool calls per question, as the small tier: T2 at most 6 tool calls, F at most 20 cursor steps. */
export const STRONG_CAP = { T2: T2_MAX_TOOL_CALLS, F: F_MAX_STEPS } as const;
/** `--max-turns` backstop only (the gateway holds the cap): the cap, the final reply, and room for refused calls. */
export const STRONG_MAX_TURNS = { T2: T2_MAX_TOOL_CALLS + 4, F: F_MAX_STEPS + 5 } as const;
/** What the gateway answers to an F tool call past the cap. */
export const F_CAP_TEXT = `Not run: the step cap of ${F_MAX_STEPS} is reached; the walk is over.`;
/** The small tier's first F turn: the goal, the empty walk, and no last result yet (runFerrata's first message). */
const F_FIRST_RESULT = 'Nothing yet. Make your first step.';

/**
 * Switched on for every `claude -p`: no CLAUDE.md files, no auto memory, no advisor tool (a server-side tool that
 * would consult another model), and no extended thinking (the small tier runs with thinking off for every method).
 */
export const ISOLATION_ENV: Readonly<Record<string, string>> = {
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  CLAUDE_CODE_DISABLE_ADVISOR_TOOL: '1',
  CLAUDE_CODE_DISABLE_THINKING: '1',
};

/** The MCP server each arm talks to, and the committed config it is reached through. */
export const MCP_SERVER = { T2: 'relate', F: 'ferrata' } as const;
export const mcpConfigPath = (method: 'T2' | 'F'): string => join(evalRoot, 'mcp', `${MCP_SERVER[method]}.json`);

/** The small tier's F tool set (cursorTools without routes). */
export const F_TOOLS: readonly string[] = (cursorTools({ routes: false }) as { function: { name: string } }[]).map((t) => t.function.name);
/** Ferrata MCP tools that are not in the small tier's F set; hidden from the model. */
const F_HIDDEN = ['routes', 'confirm', 'reset'];
const T2_TOOLS = ['get_schema', 'read_cypher'];

/** `--allowedTools`: exactly the arm's tools (T1 has none). */
export function allowedTools(method: StrongMethod): string[] {
  if (method === 'T2') return T2_TOOLS.map((t) => `mcp__relate__${t}`);
  if (method === 'F') return F_TOOLS.map((t) => `mcp__ferrata__${t}`);
  return [];
}

/** `--disallowedTools`: the server's other tools, removed from the model's tool list. */
export function hiddenTools(method: StrongMethod): string[] {
  return method === 'F' ? F_HIDDEN.map((t) => `mcp__ferrata__${t}`) : [];
}

/** The `--mcp-config` JSON for one question: the committed template with `{run}` set to the question id. */
export function mcpConfigFor(method: 'T2' | 'F', run: string, file = mcpConfigPath(method)): string {
  const t = readFileSync(file, 'utf8');
  if (!t.includes('{run}')) throw new Error(`${file} has no {run} slot`);
  return JSON.stringify(JSON.parse(t.replaceAll('{run}', encodeURIComponent(run))));
}

/**
 * The small tier's prompts, verbatim: T1 has no system prompt, T2 its system prompt. F adds none of its own: the
 * agent's SYSTEM_PROMPT reaches the model as Ferrata MCP's server instructions (mcpInstructions, the prompt without its
 * loop-only line), which Claude Code places in the conversation's system note as for any client. F's user message is
 * the small tier's first turn.
 */
export function strongPrompt(method: StrongMethod, question: string, t1Template?: string): { system: string; user: string } {
  if (method === 'T1') return { system: '', user: t1Prompt(t1Template ?? loadT1Prompt(), question) };
  if (method === 'T2') return { system: T2_SYSTEM, user: question };
  const empty: WalkState = { goal: question, steps: [], pattern: null, cypher: null, frontier: null };
  return { system: '', user: `Goal: ${question}\n\n${renderState(empty)}\n\nLast result:\n${F_FIRST_RESULT}` };
}

/**
 * The `claude -p` arguments for one question. The user prompt goes on stdin (no positional prompt, so no variadic
 * flag can take it, and no command-line length limit applies).
 */
export function claudeArgs(o: { method: StrongMethod; system: string; mcpConfig?: string }): string[] {
  const args = [
    '-p',
    '--model', STRONG_MODEL,
    '--effort', STRONG_EFFORT,
    '--output-format', 'json',
    '--setting-sources', 'project',
    '--settings', JSON.stringify({ disableAllHooks: true }),
    '--disable-slash-commands',
    '--strict-mcp-config',
    '--no-session-persistence',
    '--permission-mode', 'dontAsk',
    '--tools', '',
    '--system-prompt', o.system,
  ];
  if (o.method !== 'T1') {
    if (!o.mcpConfig) throw new Error(`${o.method} needs an --mcp-config`);
    args.push('--mcp-config', o.mcpConfig, '--allowedTools', allowedTools(o.method).join(','));
    const hidden = hiddenTools(o.method);
    if (hidden.length) args.push('--disallowedTools', hidden.join(','));
    args.push('--max-turns', String(STRONG_MAX_TURNS[o.method]));
  }
  return args;
}

/**
 * What `claude -p` gets from the parent's environment: the OS basics (paths, home, temp, locale), proxy and CA
 * settings, and CLAUDE_CONFIG_DIR (where the logged-in subscription's credentials live when it is moved). Nothing
 * else: no ANTHROPIC_* (an API key, base URL or model override would change who answers or who pays), no other
 * CLAUDE* (a parent Claude Code session's settings, ids and sockets), no project or API secrets.
 */
export const ENV_ALLOW: readonly string[] = [
  'PATH', 'PATHEXT', 'SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'OS', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
  'USERPROFILE', 'HOME', 'HOMEDRIVE', 'HOMEPATH', 'USERNAME', 'USER', 'LOGNAME', 'SHELL',
  'APPDATA', 'LOCALAPPDATA', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'CommonProgramFiles',
  'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'CLAUDE_CONFIG_DIR',
];
const ALLOW = new Set(ENV_ALLOW.map((k) => k.toUpperCase()));

/** The environment for `claude -p`: the allowlisted parent variables (ENV_ALLOW) plus the isolation switches. */
export function claudeEnv(base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined && ALLOW.has(k.toUpperCase())) env[k] = v;
  return { ...env, ...ISOLATION_ENV };
}

const repoRoot = resolve(evalRoot, '..');
const inside = (child: string, parent: string) => {
  const r = relative(parent, child);
  return r === '' || (!r.startsWith('..') && !isAbsolute(r));
};

/** `<root>/<method>`, created if missing; refused inside the repo or when not empty (no project files may leak in). */
export function strongCwd(root: string, method: string): string {
  const dir = resolve(root, method);
  if (inside(dir, repoRoot)) throw new Error(`the claude -p working directory must be outside the repo (got ${dir})`);
  mkdirSync(dir, { recursive: true });
  const left = readdirSync(dir);
  if (left.length) throw new Error(`the claude -p working directory ${dir} is not empty (${left.slice(0, 3).join(', ')})`);
  return dir;
}

export interface ClaudeCall {
  args: string[];
  env: Record<string, string>;
  cwd: string;
  stdin: string;
}

export function strongCall(o: { method: StrongMethod; question: Question; cwd: string; t1Template?: string; mcpConfig?: string; env?: NodeJS.ProcessEnv }): ClaudeCall {
  const p = strongPrompt(o.method, o.question.question, o.t1Template);
  const mcpConfig = o.method === 'T1' ? undefined : (o.mcpConfig ?? mcpConfigFor(o.method, o.question.id));
  return { args: claudeArgs({ method: o.method, system: p.system, mcpConfig }), env: claudeEnv(o.env), cwd: o.cwd, stdin: p.user };
}

// ---------------------------------------------------------------- running claude and reading its result

export interface Spawned {
  stdout: string;
  stderr: string;
  code: number | null;
  ms: number;
  timedOut: boolean;
}
export type ClaudeRunner = (call: ClaudeCall) => Promise<Spawned>;

/** `claude --version` (e.g. "2.1.339 (Claude Code)"); throws when the binary does not answer. */
export function claudeVersionOf(bin = 'claude'): string {
  const r = spawnSync(bin, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 60_000, env: claudeEnv() });
  const v = (r.stdout ?? '').trim().split(/\r?\n/)[0] ?? '';
  if (r.status !== 0 || !v) throw new Error(`${bin} --version failed: ${(r.stderr || r.error?.message || '').toString().slice(0, 300)}`);
  return v;
}

/** Runs `claude` (or `bin`) once; kills it after `timeoutMs`. */
export function spawnClaude(bin = 'claude', timeoutMs = 15 * 60_000): ClaudeRunner {
  return (call) =>
    new Promise((resolveRun) => {
      const t0 = performance.now();
      const child = spawn(bin, call.args, { cwd: call.cwd, env: call.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill();
      }, timeoutMs);
      child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
      child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
      const done = (code: number | null) => {
        clearTimeout(timer);
        resolveRun({ stdout, stderr, code, ms: Math.round(performance.now() - t0), timedOut });
      };
      child.on('error', (e) => {
        stderr += `spawn ${e.message}`;
        done(null);
      });
      child.on('close', (code) => done(code));
      child.stdin.on('error', () => undefined);
      child.stdin.end(call.stdin, 'utf8');
    });
}

export interface ClaudeOutcome {
  /** The final reply (the result's `result`), or the error text. */
  text: string;
  isError: boolean;
  subtype: string;
  /** LLM turns (`num_turns`). */
  turns: number;
  /** Prompt tokens: input + cache creation + cache read, over every turn. */
  tokensIn: number;
  tokensOut: number;
  /** The model id the run reports (the one with the most output tokens). */
  model: string | null;
  /** A usage or rate limit: stop the run, do not record the question. */
  limit: boolean;
  /** Not logged in, or the credentials were refused (401 / 403): stop the run, do not record the question. */
  auth: boolean;
  /** Overloaded, a 5xx, a dropped connection, a killed or unreadable run: not recorded; the resume runs it again. */
  transient: boolean;
  /** The --max-turns backstop ended the session. */
  maxTurns: boolean;
  error?: string;
}

const LIMIT = /usage limit|rate[ _-]?limit|hit your (usage )?limit|limit reached|limit will reset|out of (extra )?usage|too many requests|\b429\b/i;
const AUTH = /please run \/login|not logged in|invalid api key|authentication[_ ]error|oauth token (has )?(expired|been revoked)|\b40[13]\b|unauthori[sz]ed|forbidden/i;
const TRANSIENT = /overloaded|\b5\d\d\b|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|socket hang up|network|timed? ?out|fetch failed/i;

interface ResultJson {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  num_turns?: number;
  result?: string;
  terminal_reason?: string;
  api_error_status?: number | null;
  usage?: { input_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number; output_tokens?: number };
  modelUsage?: Record<string, { outputTokens?: number }>;
}

function resultJson(stdout: string): ResultJson | null {
  const tries = [stdout.trim(), ...stdout.trim().split(/\r?\n/).reverse()];
  for (const t of tries) {
    if (!t.startsWith('{')) continue;
    try {
      const j = JSON.parse(t) as ResultJson;
      if (j && j.type === 'result') return j;
    } catch {
      // not this line
    }
  }
  return null;
}

/** Reads `claude -p --output-format json`; classifies failures (limit, transient, turn cap, model error). */
export function parseClaudeOutput(stdout: string, stderr: string, code: number | null): ClaudeOutcome {
  const j = resultJson(stdout);
  if (!j) {
    const msg = (stderr.trim() || stdout.trim() || `claude exited with ${code}`).slice(0, 500);
    const auth = AUTH.test(msg);
    const limit = !auth && LIMIT.test(msg);
    return { text: msg, isError: true, subtype: 'no_result', turns: 0, tokensIn: 0, tokensOut: 0, model: null, limit, auth, transient: !auth && !limit, maxTurns: false, error: msg };
  }
  const u = j.usage ?? {};
  const models = Object.entries(j.modelUsage ?? {}).sort((a, b) => (b[1].outputTokens ?? 0) - (a[1].outputTokens ?? 0));
  const text = typeof j.result === 'string' ? j.result : '';
  const isError = j.is_error === true;
  const maxTurns = j.subtype === 'error_max_turns' || j.terminal_reason === 'max_turns';
  const status = typeof j.api_error_status === 'number' ? j.api_error_status : null;
  const errText = (text || j.subtype || 'error').slice(0, 500);
  const auth = isError && !maxTurns && (status === 401 || status === 403 || AUTH.test(text));
  const limit = isError && !maxTurns && !auth && (status === 429 || LIMIT.test(text));
  const transient = isError && !maxTurns && !auth && !limit && ((status !== null && status >= 500) || TRANSIENT.test(text));
  return {
    text,
    isError,
    subtype: j.subtype ?? '',
    turns: j.num_turns ?? 0,
    tokensIn: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0),
    tokensOut: u.output_tokens ?? 0,
    model: models[0]?.[0] ?? null,
    limit,
    auth,
    transient,
    maxTurns,
    ...(isError && !maxTurns ? { error: errText } : {}),
  };
}

// ---------------------------------------------------------------- the generation record of one question

export interface ToolCallRecord {
  tool: string;
  args?: unknown;
  /** Answered by the gateway (past the cap); not sent to the server. */
  refused?: boolean;
  ok?: boolean;
  /** Rows in a read_cypher result. */
  rows?: number;
  error?: string;
}

/** What GET /runs/<qid> on Ferrata's MCP server returns. */
export interface WalkSnapshot {
  state: { steps: { op: string; args: unknown; ok: boolean; refusal?: string; frontier?: number | null; ms?: number }[] } & Record<string, unknown>;
  answer?: { cypher: string; params?: Record<string, unknown> } & Record<string, unknown>;
}

export interface Observed {
  calls: ToolCallRecord[];
  walk?: WalkSnapshot;
}

/** One question's generation, before scoring. */
export interface StrongRaw {
  qid: string;
  method: StrongMethod;
  model: string;
  cypher: string | null;
  params?: Record<string, unknown>;
  /** The final reply (capped), for diagnosis. */
  text: string;
  calls: number;
  toolCalls?: number;
  tokensIn: number;
  tokensOut: number;
  ms: number;
  error?: string;
  stop?: string;
  outcome?: string;
  steps?: number;
  trace?: unknown[];
  /** `claude --version` of the run. */
  claudeVersion?: string;
  at: string;
}

const statementOf = (args: unknown): string | undefined => {
  const s = (args as { statement?: unknown } | undefined)?.statement;
  return typeof s === 'string' ? s : undefined;
};
const paramsOf = (args: unknown): Record<string, unknown> | undefined => {
  const p = (args as { parameters?: unknown } | undefined)?.parameters;
  return p && typeof p === 'object' && !Array.isArray(p) && Object.keys(p).length ? (p as Record<string, unknown>) : undefined;
};

/**
 * The method's output from the final reply and what the server saw, by the small tier's rules:
 * T1 the reply's last fenced Cypher; T2 that, else the last successful read_cypher; F the walk's answer.
 */
export function assembleRaw(method: StrongMethod, q: Question, o: ClaudeOutcome, seen: Observed = { calls: [] }): Omit<StrongRaw, 'ms' | 'at'> {
  const base = {
    qid: q.id,
    method,
    model: o.model ?? STRONG_MODEL,
    text: o.text.slice(0, 4000),
    calls: o.turns,
    tokensIn: o.tokensIn,
    tokensOut: o.tokensOut,
    ...(o.error ? { error: `llm: ${o.error}` } : {}),
    ...(o.maxTurns ? { stop: 'max_turns' } : {}),
  };
  if (method === 'T1') return { ...base, cypher: extractCypher(o.text) };

  const toolCalls = seen.calls.length;
  if (method === 'T2') {
    const trace = seen.calls.map((c) => {
      const st = statementOf(c.args);
      return {
        tool: c.tool.slice(0, 60),
        ...(st !== undefined ? { statement: st.trim().slice(0, 1000) } : {}),
        ...(c.refused ? { refused: true } : { ok: c.ok ?? false }),
        ...(c.rows !== undefined ? { rows: c.rows } : {}),
        ...(c.error ? { error: c.error.slice(0, 300) } : {}),
      };
    });
    const fenced = extractCypher(o.text);
    if (fenced) return { ...base, cypher: fenced, toolCalls, trace };
    const last = [...seen.calls].reverse().find((c) => c.tool === 'read_cypher' && c.ok && statementOf(c.args)?.trim());
    const params = last ? paramsOf(last.args) : undefined;
    return { ...base, cypher: last ? statementOf(last.args)!.trim() : null, ...(params ? { params } : {}), toolCalls, trace };
  }

  const steps = seen.walk?.state.steps ?? [];
  const trace = steps.map((s) => ({ op: s.op, args: s.args, ok: s.ok, ...(s.refusal ? { refusal: s.refusal } : {}), frontier: s.frontier, ms: s.ms }));
  const answer = seen.walk?.answer;
  const atCap = seen.calls.some((c) => c.refused && !c.error) || seen.calls.filter((c) => !c.refused).length >= F_MAX_STEPS || o.maxTurns;
  const outcome = answer ? 'answered' : o.error ? 'error' : atCap ? 'step_cap' : 'gave_up';
  const params = answer?.params && Object.keys(answer.params).length ? answer.params : undefined;
  return { ...base, cypher: answer?.cypher ?? null, ...(params ? { params } : {}), toolCalls, outcome, steps: steps.length, trace };
}

// ---------------------------------------------------------------- the gateway between Claude Code and an MCP server

export interface Gateway {
  url: string;
  port: number;
  /** Tool calls seen for one question (its `run`), in order, refused ones included. */
  calls(run: string): ToolCallRecord[];
  close(): Promise<void>;
}

const HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'proxy-connection', 'upgrade', 'host', 'content-length']);
const copyHeaders = (h: IncomingHttpHeaders) => Object.fromEntries(Object.entries(h).filter(([k, v]) => v !== undefined && !HOP.has(k.toLowerCase()))) as Record<string, string | string[]>;

/** The JSON-RPC message with `id` in a JSON or SSE response body. */
function rpcReply(body: string, id: unknown): { result?: { isError?: boolean; content?: { type?: string; text?: string }[] } } | null {
  const candidates = body.trimStart().startsWith('{') || body.trimStart().startsWith('[')
    ? [body]
    : body.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim());
  for (const c of candidates) {
    try {
      const j = JSON.parse(c) as unknown;
      for (const m of Array.isArray(j) ? j : [j]) if (m && typeof m === 'object' && (m as { id?: unknown }).id === id) return m as never;
    } catch {
      // not JSON
    }
  }
  return null;
}

/** Fills ok / rows / error of a forwarded tool call from the server's reply. */
function noteReply(rec: ToolCallRecord, reply: ReturnType<typeof rpcReply>): void {
  const r = reply?.result;
  if (!r) {
    rec.ok = false;
    rec.error = 'no result';
    return;
  }
  const text = (r.content ?? []).map((c) => c.text ?? '').join('');
  rec.ok = r.isError !== true;
  if (!rec.ok) {
    rec.error = text.slice(0, 300);
    return;
  }
  try {
    const j = JSON.parse(text) as { rows?: unknown[] };
    if (Array.isArray(j.rows)) rec.rows = j.rows.length;
  } catch {
    // not a row result
  }
}

/**
 * An HTTP pass-through to an MCP server that counts `tools/call` requests per `?run=` and answers every call past
 * `cap` itself with `capText` (an MCP tool error), without sending it on. Everything else is forwarded as is
 * (POST, the GET event stream, DELETE), streaming. `forwardQuery: false` drops the query string upstream.
 */
export async function startGateway(o: { port: number; upstream: string; cap: number; capText: string; forwardQuery?: boolean; log?: (m: string) => void }): Promise<Gateway> {
  const up = new URL(o.upstream);
  const runs = new Map<string, ToolCallRecord[]>();
  const listFor = (run: string) => runs.get(run) ?? runs.set(run, []).get(run)!;

  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url ?? '/', 'http://gateway');
      const run = url.searchParams.get('run') ?? '';
      let rec: ToolCallRecord | undefined;
      let id: unknown;
      if (req.method === 'POST' && body.length) {
        try {
          type Rpc = { method?: string; id?: unknown; params?: { name?: unknown; arguments?: unknown } };
          const msg = JSON.parse(body.toString('utf8')) as Rpc | Rpc[];
          if (Array.isArray(msg) && msg.some((m) => m?.method === 'tools/call')) {
            // A batch could carry more calls than the cap allows in one go: refused whole, every call counted.
            const why = 'batched tool calls are not supported';
            const list = listFor(run);
            for (const m of msg) if (m?.method === 'tools/call') list.push({ tool: String(m.params?.name ?? ''), args: m.params?.arguments ?? {}, refused: true, error: why });
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify(msg.filter((m) => m && m.id !== undefined).map((m) => ({ jsonrpc: '2.0', id: m.id, error: { code: -32600, message: why } }))));
            return;
          }
          if (msg && !Array.isArray(msg) && msg.method === 'tools/call') {
            id = msg.id;
            rec = { tool: String(msg.params?.name ?? ''), args: msg.params?.arguments ?? {} };
            const list = listFor(run);
            const forwarded = list.filter((c) => !c.refused).length;
            list.push(rec);
            if (forwarded >= o.cap) {
              rec.refused = true;
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: o.capText }], isError: true } }));
              return;
            }
          }
        } catch {
          // not JSON-RPC: forward as is
        }
      }
      const path = o.forwardQuery === false ? url.pathname : `${url.pathname}${url.search}`;
      const headers = { ...copyHeaders(req.headers), host: up.host, ...(body.length ? { 'content-length': String(body.length) } : {}) };
      const upReq = httpRequest({ hostname: up.hostname, port: up.port, path, method: req.method, headers }, (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, copyHeaders(upRes.headers));
        let seen = '';
        upRes.on('data', (c: Buffer) => {
          if (rec && seen.length < 2_000_000) seen += c.toString('utf8');
          res.write(c);
        });
        upRes.on('end', () => {
          if (rec) noteReply(rec, rpcReply(seen, id));
          res.end();
        });
        upRes.on('error', () => res.destroy());
      });
      upReq.on('error', (e) => {
        if (rec) Object.assign(rec, { ok: false, error: `gateway: ${e.message}` });
        o.log?.(`gateway: ${e.message}`);
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: id ?? null, error: { code: -32000, message: `upstream unreachable: ${e.message}` } }));
      });
      // the client went away before the reply was complete (e.g. it closed the event stream): stop the upstream request
      res.on('close', () => {
        if (!res.writableFinished) upReq.destroy();
      });
      upReq.end(body);
    });
  });
  server.requestTimeout = 0;
  await new Promise<void>((r, j) => {
    server.once('error', j);
    server.listen(o.port, '127.0.0.1', () => r());
  });
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    calls: (run) => [...(runs.get(run) ?? [])].map((c) => ({ ...c })),
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

// ---------------------------------------------------------------- RAM guard

/** Waits until free RAM is at least `min` bytes (a full-store process takes ~7-8 GB); throws after `maxWaitMs`. */
export async function waitForRam(
  min: number,
  o: { free?: () => number; sleep?: (ms: number) => Promise<void>; pollMs?: number; maxWaitMs?: number; log?: (m: string) => void } = {},
): Promise<{ waitedMs: number }> {
  const free = o.free ?? freemem;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const poll = o.pollMs ?? 180_000;
  const max = o.maxWaitMs ?? 3_600_000;
  const gb = (b: number) => `${(b / 1e9).toFixed(1)} GB`;
  let waited = 0;
  while (free() < min) {
    if (waited >= max) throw new Error(`free RAM stayed below ${gb(min)} for ${Math.round(waited / 60000)} min (now ${gb(free())}); nothing opened`);
    o.log?.(`free RAM ${gb(free())} < ${gb(min)}; waiting ${Math.round(poll / 1000)} s (waited ${Math.round(waited / 1000)} s)`);
    await sleep(poll);
    waited += poll;
  }
  return { waitedMs: waited };
}

// ---------------------------------------------------------------- the baselines' store

/** The ledger's labels: what recorded walks leave in a store. */
export const LEDGER_LABELS = ['Walk', 'Step', 'Route'] as const;

/** Ledger nodes in the store (one label count each, so the label index answers). */
export async function ledgerNodes(engine: Engine): Promise<number> {
  let n = 0;
  for (const l of LEDGER_LABELS) {
    const r = await engine.query(`MATCH (n:${l}) RETURN count(n) AS n`);
    n += Number((r.rows[0] as Record<string, unknown> | undefined)?.n ?? 0);
  }
  return n;
}

/**
 * T1 and T2 run on a store with no recorded walks: Relate's get_schema lists every label, and walks recorded by other
 * runs hold questions and their compiled queries.
 */
async function assertBaselineStore(engine: Engine): Promise<void> {
  const n = await ledgerNodes(engine);
  if (n > 0) {
    throw new Error(
      `T1 and T2 run on a store with no recorded walks, and this one holds ${n} Walk/Step/Route nodes. Pass --store <a clean copy>, ` +
        'e.g. git archive HEAD stores/offshoreleaks | tar -x -C <dir> (a fresh clone has none).',
    );
  }
}

// ---------------------------------------------------------------- the run

/** A started arm: its servers and gateway, up while the arm's questions are generated. */
export interface ArmSession {
  mcpConfig(qid: string): string;
  /** What the gateway and the server saw for one question. */
  observe(qid: string): Promise<Observed>;
  /** F: the arm holds the store in this process; scoring uses it before the arm closes. */
  scorer?: { engine: Engine; catalog: Catalog };
  close(): Promise<void>;
}

export interface Scorer {
  engine: Engine;
  catalog: Catalog;
  close(): Promise<void>;
}

export interface StrongOptions {
  method: StrongMethod;
  questions: Question[];
  gold: GoldEntry[];
  concurrency: number;
  /** The scored results (JSONL, one Candidate per line). */
  out: string;
  resume: boolean;
  /** The clean, empty working directory for claude -p (strongCwd). */
  cwd: string;
  claude: ClaudeRunner;
  /** Generation lines (one StrongRaw per question). Default: eval/.cache/strong/<out name>-<hash>.gen.jsonl. */
  rawOut?: string;
  t1Template?: string;
  /** T2 / F: starts the arm's servers; called only when there is something to generate. */
  startArm?: () => Promise<ArmSession>;
  /** Opens the store to score with; called only when there is something to score and the arm holds no store. */
  openScorer: () => Promise<Scorer>;
  env?: NodeJS.ProcessEnv;
  /** `claude --version`, stamped on every line. */
  claudeVersion?: string;
  /** Stop after this many transient failures in a row (they are not recorded; the resume runs them again). */
  maxTransientInARow?: number;
  log?: (m: string) => void;
  onRaw?: (r: StrongRaw, done: number, total: number) => void;
  onCandidate?: (c: Candidate, i: number, n: number) => void;
}

export type StrongRun = Candidate[] & { stopped?: 'limit' | 'auth' | 'infra' | 'transient' };

/** eval/.cache/strong/<name>-<hash of the out path>.gen.jsonl. */
export function rawPathFor(out: string): string {
  const abs = resolve(out);
  const h = createHash('sha256').update(abs).digest('hex').slice(0, 8);
  return join(evalRoot, '.cache', 'strong', `${basename(abs).replace(/\.jsonl$/i, '')}-${h}.gen.jsonl`);
}

function readRaw(file: string): StrongRaw[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l) as StrongRaw);
}

/** Runs one strong-tier method over the questions (see the top of this file). */
export async function runStrong(o: StrongOptions): Promise<StrongRun> {
  if (o.method !== 'T1' && !o.startArm) throw new Error(`${o.method} needs startArm (its MCP server)`);
  const log = o.log ?? (() => undefined);
  const rawOut = o.rawOut ?? rawPathFor(o.out);
  mkdirSync(dirname(o.out), { recursive: true });
  mkdirSync(dirname(rawOut), { recursive: true });
  if (!o.resume) {
    writeFileSync(o.out, '');
    writeFileSync(rawOut, '');
  }
  const want = new Set(o.questions.map((q) => q.id));
  const scored = new Map(readCandidates(o.out).filter((c) => want.has(c.qid) && c.tier === 'strong' && c.method === o.method).map((c) => [c.qid, c]));
  const raws = new Map(readRaw(rawOut).filter((r) => want.has(r.qid) && r.method === o.method).map((r) => [r.qid, r]));

  // ---- generate
  const todo = o.questions.filter((q) => !scored.has(q.id) && !raws.has(q.id));
  let stopped: StrongRun['stopped'];
  let arm: ArmSession | undefined;
  const baseline = o.method === 'T1' || o.method === 'T2';
  /** T1: the store opened for the check, kept for scoring (generation does not need it). */
  let held: Scorer | undefined;
  if (baseline && todo.length) {
    // Before any claude call; T2 closes it again so Relate serve is the only process holding the store.
    const sc = await o.openScorer();
    try {
      await assertBaselineStore(sc.engine);
    } catch (e) {
      await sc.close();
      throw e;
    }
    if (o.method === 'T1') held = sc;
    else await sc.close();
  }
  try {
    if (todo.length) {
      if (o.startArm) arm = await o.startArm();
      let next = 0;
      let transientRun = 0;
      const maxTransient = o.maxTransientInARow ?? 3;
      const worker = async () => {
        while (!stopped && next < todo.length) {
          const q = todo[next++]!;
          const call = strongCall({ method: o.method, question: q, cwd: o.cwd, t1Template: o.t1Template, mcpConfig: arm?.mcpConfig(q.id), env: o.env });
          const run = await o.claude(call);
          const out = parseClaudeOutput(run.stdout, run.stderr, run.code);
          if (run.timedOut) Object.assign(out, { transient: true, limit: false, error: `timed out after ${Math.round(run.ms / 1000)} s` });
          if (out.limit || out.auth) {
            stopped = out.auth ? 'auth' : 'limit';
            log(`${q.id}: ${out.auth ? 'not logged in or credentials refused' : 'usage limit'}: ${out.text.slice(0, 200)}; stopping (the resume runs it again)`);
            break;
          }
          if (out.transient) {
            log(`${q.id}: transient failure, not recorded: ${(out.error ?? out.text).slice(0, 200)}`);
            if (++transientRun >= maxTransient) {
              stopped = 'transient';
              log(`${transientRun} transient failures in a row; stopping`);
            }
            continue;
          }
          transientRun = 0;
          const seen = arm && o.method !== 'T1' ? await arm.observe(q.id) : { calls: [] };
          if (o.method !== 'T1' && !out.error && seen.calls.length === 0) {
            // No tool call reached the server: its MCP connection failed, so this is not an attempt at the method.
            stopped = 'infra';
            log(`${q.id}: no tool call reached the ${MCP_SERVER[o.method]} server; stopping (check the server, then resume)`);
            break;
          }
          const raw: StrongRaw = { ...assembleRaw(o.method, q, out, seen), ...(o.claudeVersion ? { claudeVersion: o.claudeVersion } : {}), ms: run.ms, at: new Date().toISOString() };
          appendFileSync(rawOut, JSON.stringify(raw) + '\n');
          raws.set(q.id, raw);
          o.onRaw?.(raw, raws.size, o.questions.length);
        }
      };
      await Promise.all(Array.from({ length: Math.max(1, Math.min(o.concurrency, todo.length)) }, worker));
    }
    if (!arm?.scorer && arm) {
      await arm.close();
      arm = undefined;
    }

    // ---- score
    const toScore = o.questions.filter((q) => !scored.has(q.id) && raws.has(q.id));
    if (toScore.length) {
      const sc: Scorer = arm?.scorer ? { ...arm.scorer, close: async () => undefined } : (held ?? (await o.openScorer()));
      held = undefined;
      try {
        if (baseline) await assertBaselineStore(sc.engine);
        const grounding = memoEngine(sc.engine);
        const goldById = new Map(o.gold.map((g) => [g.id, g]));
        for (const q of toScore) {
          const r = raws.get(q.id)!;
          const t0 = performance.now();
          const c: Candidate = {
            qid: q.id, method: o.method, tier: 'strong', model: r.model, cypher: r.cypher, columns: [], rows: [],
            calls: r.calls, tokensIn: r.tokensIn, tokensOut: r.tokensOut, usd: 0, costNote: 'subscription', ms: 0, violations: [],
          };
          if (r.params) c.params = r.params;
          if (r.toolCalls !== undefined) c.toolCalls = r.toolCalls;
          if (r.stop) c.stop = r.stop;
          if (r.outcome) c.outcome = r.outcome;
          if (r.steps !== undefined) c.steps = r.steps;
          if (r.trace?.length) c.trace = r.trace;
          if (r.claudeVersion) c.claudeVersion = r.claudeVersion;
          await scoreCandidate(c, { cypher: r.cypher, params: r.params, error: r.error }, { question: q, gold: goldById.get(q.id), engine: sc.engine, catalog: sc.catalog, grounding });
          c.ms = r.ms + Math.round(performance.now() - t0);
          c.at = new Date().toISOString();
          appendFileSync(o.out, JSON.stringify(c) + '\n');
          scored.set(q.id, c);
          o.onCandidate?.(c, scored.size - 1, o.questions.length);
        }
      } finally {
        await sc.close();
      }
    }
  } finally {
    await arm?.close();
    await held?.close();
  }

  const cands = o.questions.map((q) => scored.get(q.id)).filter((c): c is Candidate => !!c) as StrongRun;
  if (stopped) cands.stopped = stopped;
  return cands;
}

// ---------------------------------------------------------------- the arms' servers

/** Free RAM needed before a process opens the full store (~7-8 GB). */
export const MIN_FREE_RAM = Number(process.env.FERRATA_MIN_FREE_RAM_GB ?? 9) * 1e9;
/** Where the servers themselves listen; Claude Code reaches them through the gateway on the eval/mcp/*.json port. */
export const UPSTREAM_PORT = { T2: 17477, F: 17478 } as const;

/**
 * F's run tag for one question: the MCP session's `?run=`, which the server records as the walk's runId, so the
 * strong tier's walks are told apart from the small tier's (runId `eval-small-F`) in the same store's ledger, and a
 * later run's (`--run-tag v2`: `eval-strong-F-v2.<qid>`) from an earlier one's.
 */
export const strongRunId = (qid: string, tag?: string): string => `eval-strong-F${tag ? `-${tag}` : ''}.${qid}`;

/** The gateway's port: the one in the committed MCP config. */
export function gatewayPort(method: 'T2' | 'F'): number {
  const cfg = JSON.parse(mcpConfigFor(method, 'x')) as { mcpServers: Record<string, { url: string }> };
  return Number(new URL(cfg.mcpServers[MCP_SERVER[method]]!.url).port);
}

/** `relate serve -d <store> --read-only --mcp <port> --auth none`, up once the MCP surface listens. */
export async function startRelateServe(o: { bin: string; store: string; port: number; log?: (m: string) => void; readyTimeoutMs?: number }): Promise<{ close(): Promise<void> }> {
  const args = ['serve', '-d', o.store, '--read-only', '--mcp', String(o.port), '--auth', 'none', '--query-timeout-secs', '60'];
  o.log?.(`starting ${o.bin} ${args.join(' ')}`);
  const child = spawn(o.bin, args, { env: { ...process.env, RELATE_TELEMETRY: '0' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const exited = new Promise<number | null>((r) => child.once('exit', (code) => r(code)));
  let seen = '';
  await new Promise<void>((ok, fail) => {
    const timer = setTimeout(() => fail(new Error(`relate serve did not start its MCP surface in ${Math.round((o.readyTimeoutMs ?? 600_000) / 1000)} s`)), o.readyTimeoutMs ?? 600_000);
    const onData = (d: Buffer) => {
      seen += d.toString('utf8');
      if (/MCP \(streamable HTTP\) listening/.test(seen)) {
        clearTimeout(timer);
        ok();
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('error', (e) => {
      clearTimeout(timer);
      fail(e);
    });
    void exited.then((code) => {
      clearTimeout(timer);
      fail(new Error(`relate serve exited (${code}) before it listened:\n${seen.slice(-1500)}`));
    });
  }).catch(async (e) => {
    child.kill();
    throw e;
  });
  o.log?.(seen.trim().split(/\r?\n/).slice(-2).join(' | '));
  return {
    close: async () => {
      child.kill();
      await Promise.race([exited, new Promise((r) => setTimeout(r, 30_000))]);
    },
  };
}

/** T2: Relate serve (read-only) on `store`, and the gateway that caps it at 6 tool calls per question. */
export async function startRelateArm(o: { store: string; relateBin: string; log?: (m: string) => void }): Promise<ArmSession> {
  const relate = await startRelateServe({ bin: o.relateBin, store: o.store, port: UPSTREAM_PORT.T2, log: o.log });
  let gw: Gateway;
  try {
    // Relate's MCP surface answers on any path; the question id stays with the gateway.
    gw = await startGateway({ port: gatewayPort('T2'), upstream: `http://127.0.0.1:${UPSTREAM_PORT.T2}`, cap: STRONG_CAP.T2, capText: LIMIT_REACHED, forwardQuery: false, log: o.log });
  } catch (e) {
    await relate.close();
    throw e;
  }
  return {
    mcpConfig: (qid) => mcpConfigFor('T2', qid),
    observe: async (qid) => ({ calls: gw.calls(qid) }),
    close: async () => {
      await gw.close();
      await relate.close();
    },
  };
}

/**
 * F: Ferrata's MCP server over HTTP (startMcp, what `ferrata mcp --http <port> [--record]` runs) on `store`, opened
 * in this process so it closes cleanly and scoring reuses it; and the gateway that caps it at 20 steps per question.
 */
export async function startFerrataArm(o: { store: string; record: boolean; runTag?: string; log?: (m: string) => void }): Promise<ArmSession> {
  process.env.RELATE_TELEMETRY = '0';
  const { openNative } = await import('@ferrata/engine-native');
  const { loadCatalog, prepareNames } = await import('@ferrata/core');
  const { startMcp } = await import('ferrata');
  const t0 = performance.now();
  const engine = openNative(o.store, { readOnly: !o.record, timeoutMs: 60_000 });
  let closeAll = async () => engine.close();
  try {
    const catalog = await loadCatalog(engine);
    if (!catalog) throw new Error(`${o.store} has no catalog; build the store first`);
    await prepareNames(engine, catalog);
    o.log?.(`opened ${o.store} ${o.record ? 'writable (recording walks)' : 'read-only'} with its name index in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
    const srv = await startMcp({ engine, catalog, transport: { http: UPSTREAM_PORT.F }, record: o.record, log: o.log });
    closeAll = async () => {
      await srv.close();
      await engine.close();
    };
    const gw = await startGateway({ port: gatewayPort('F'), upstream: `http://127.0.0.1:${UPSTREAM_PORT.F}`, cap: STRONG_CAP.F, capText: F_CAP_TEXT, log: o.log });
    return {
      mcpConfig: (qid) => mcpConfigFor('F', strongRunId(qid, o.runTag)),
      observe: async (qid) => {
        const run = strongRunId(qid, o.runTag);
        const r = await fetch(`http://127.0.0.1:${UPSTREAM_PORT.F}/runs/${encodeURIComponent(run)}`);
        return { calls: gw.calls(run), ...(r.ok ? { walk: (await r.json()) as WalkSnapshot } : {}) };
      },
      scorer: { engine, catalog },
      close: async () => {
        await gw.close();
        await closeAll();
      },
    };
  } catch (e) {
    await closeAll();
    throw e;
  }
}
