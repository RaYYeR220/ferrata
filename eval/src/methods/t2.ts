import { ANSWER_SHAPE, capAnswer, type Budget, type LlmClient } from '@ferrata/agent';
import type { Catalog, Engine, QueryResult } from '@ferrata/core';
import { errText, normalizeResult } from '../exec';
import { maskLiterals } from '../score';
import { extractCypher, Meter, methodError, type MethodOutput } from './common';

export const T2_MAX_TOOL_CALLS = 6;
const MAX_TOKENS = 800;
const MAX_ROWS = 50;
const MAX_RESULT_CHARS = 8000;

export const T2_SYSTEM = [
  'You answer questions about a graph database by writing Cypher.',
  'Tools: get_schema shows the node labels with their property keys and types, and the relationship types between them; ' +
    'read_cypher runs one read-only Cypher statement and returns at most 50 rows, or the error.',
  `You may make at most ${T2_MAX_TOOL_CALLS} tool calls.`,
  'Finish by replying with the one Cypher statement that answers the question, in a ```cypher fenced block.',
  ANSWER_SHAPE,
].join('\n');

export const LIMIT_REACHED = `The limit of ${T2_MAX_TOOL_CALLS} tool calls is reached. Reply now with the final Cypher statement in a \`\`\`cypher fenced block.`;

/** Relate MCP's own read guard wording. */
export const READ_ONLY_REJECTION = 'Only MATCH queries are allowed for read-query';
const WRITE = /\b(CREATE|MERGE|INSERT|DELETE|DETACH|SET|REMOVE|DROP|LOAD\s+CSV|FOREACH|ALTER|GRANT|DENY|REVOKE)\b|\bIN\s+TRANSACTIONS\b/i;

/** The same two tools Relate MCP serves for reading (descriptions and argument names as Relate's). */
export const T2_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'get_schema',
      description:
        'Get the schema of the graph store: node labels with their property keys and inferred types, and the relationship types between them.',
      parameters: {
        type: 'object',
        properties: { sample_size: { type: 'integer', description: 'Ignored here: the schema comes from the full store catalog.' } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_cypher',
      description: "Execute one read-only Cypher statement. Returns the result's rows. Write and schema (DDL) statements are rejected.",
      parameters: {
        type: 'object',
        properties: {
          statement: { type: 'string', description: 'The Cypher statement.' },
          parameters: { type: 'object', description: "The statement's parameters." },
        },
        required: ['statement'],
      },
    },
  },
];

const TYPE_NAMES: [RegExp, string][] = [
  [/^STRING/, 'String'],
  [/^(INTEGER|INT|LONG)/, 'Integer'],
  [/^(FLOAT|DOUBLE)/, 'Float'],
  [/^BOOL/, 'Boolean'],
  [/^LIST/, 'List'],
  [/^MAP/, 'Map'],
  [/^(DATE|LOCAL|ZONED|DURATION|TIME)/, 'Temporal'],
  [/^POINT/, 'Point'],
];
const typeName = (t: string) => TYPE_NAMES.find(([re]) => re.test(t.toUpperCase()))?.[1] ?? t;

/**
 * `get_schema` from the catalog, in Relate MCP's `get_schema` shape: keyed by label, each with
 * `{type: 'node', count, properties: {key: {type}}, relationships: {TYPE: {direction: 'out', labels, properties}}}`.
 */
export function schemaFromCatalog(cat: Catalog): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const { name, count } of cat.labels) {
    const properties: Record<string, { type: string }> = {};
    for (const p of cat.props) if (p.ownerKind === 'node' && p.owner === name) properties[p.key] = { type: typeName(p.type) };
    const relationships: Record<string, { direction: 'out'; labels: string[]; properties?: Record<string, { type: string }> }> = {};
    for (const t of cat.relTypes) {
      if (t.from !== name) continue;
      const r = (relationships[t.type] ??= { direction: 'out', labels: [] });
      if (!r.labels.includes(t.to)) r.labels.push(t.to);
    }
    for (const [type, r] of Object.entries(relationships)) {
      r.labels.sort();
      const props: Record<string, { type: string }> = {};
      for (const p of cat.props) if (p.ownerKind === 'rel' && p.owner === type) props[p.key] = { type: typeName(p.type) };
      if (Object.keys(props).length) r.properties = props;
    }
    const entry: Record<string, unknown> = { type: 'node', count };
    if (Object.keys(properties).length) entry.properties = properties;
    if (Object.keys(relationships).length) entry.relationships = relationships;
    out[name] = entry;
  }
  return out;
}

const jsonSafe = (x: unknown): string => JSON.stringify(x, (_k, v) => (typeof v === 'bigint' ? Number(v) : v));
const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

interface Ran {
  statement: string;
  params?: Record<string, unknown>;
  raw?: QueryResult;
  error?: string;
}

/**
 * T2, agentic text2cypher: get_schema and read_cypher, at most 6 tool calls, errors fed back as text.
 * The answer is the fenced Cypher of the last assistant text; failing that, the last successful read_cypher.
 */
export async function runT2(o: { question: string; llm: LlmClient; budget: Budget; engine: Engine; catalog: Catalog }): Promise<MethodOutput> {
  const m = new Meter(o.llm, o.budget);
  const messages: unknown[] = [
    { role: 'system', content: T2_SYSTEM },
    { role: 'user', content: o.question },
  ];
  let schema: string | null = null;
  let toolCalls = 0;
  let lastText: string | null = null;
  let lastOk: Ran | null = null;
  const failed = new Map<string, string>();
  const trace: { tool: string; statement?: string; ok: boolean; rows?: number; error?: string }[] = [];
  const key = (s: string, p?: Record<string, unknown>) => s.trim() + '\u0000' + jsonSafe(p ?? {});

  const readCypher = async (args: Record<string, unknown>): Promise<string> => {
    const statement = args.statement;
    if (typeof statement !== 'string' || !statement.trim()) return 'Error: "statement" must be a non-empty string';
    const params = isObj(args.parameters) ? args.parameters : undefined;
    const st = statement.trim().slice(0, 1000);
    // A backslash outside a string is refused too: Relate reads \u escapes in keywords (\u0053ET is SET).
    const bare = maskLiterals(statement);
    if (WRITE.test(bare) || bare.includes('\\')) {
      trace.push({ tool: 'read_cypher', statement: st, ok: false, error: READ_ONLY_REJECTION });
      return READ_ONLY_REJECTION;
    }
    try {
      const raw = await o.engine.query(statement, params);
      lastOk = { statement: statement.trim(), params, raw };
      trace.push({ tool: 'read_cypher', statement: st, ok: true, rows: raw.rows.length });
      return jsonSafe(capAnswer({ columns: raw.columns, rows: raw.rows }, { rows: MAX_ROWS, chars: MAX_RESULT_CHARS }));
    } catch (e) {
      const msg = errText(e);
      failed.set(key(statement, params), msg);
      trace.push({ tool: 'read_cypher', statement: st, ok: false, error: msg.slice(0, 300) });
      return `Error: ${msg}`;
    }
  };

  const runTool = async (name: string, rawArgs: string): Promise<string> => {
    let args: unknown;
    try {
      args = rawArgs && rawArgs.trim() ? JSON.parse(rawArgs) : {};
    } catch {
      return 'Error: arguments are not valid JSON';
    }
    if (!isObj(args)) return 'Error: arguments must be a JSON object';
    if (name === 'get_schema') {
      trace.push({ tool: 'get_schema', ok: true });
      return (schema ??= JSON.stringify(schemaFromCatalog(o.catalog)));
    }
    if (name !== 'read_cypher') trace.push({ tool: name.slice(0, 60), ok: false, error: 'unknown tool' });
    if (name === 'read_cypher') return readCypher(args);
    return `Error: unknown tool ${JSON.stringify(name)}; the tools are get_schema and read_cypher`;
  };

  let error: string | undefined;
  try {
    for (;;) {
      const final = toolCalls >= T2_MAX_TOOL_CALLS;
      if (final) messages.push({ role: 'user', content: LIMIT_REACHED });
      const turn = await m.chat(messages.slice(), T2_TOOLS, MAX_TOKENS);
      if (turn.content?.trim()) lastText = turn.content;
      if (final || turn.toolCalls.length === 0) break;
      const calls = turn.toolCalls.map((c, i) => ({ ...c, id: c.id || `call_${m.calls}_${i}` }));
      messages.push({
        role: 'assistant',
        content: turn.content ?? null,
        tool_calls: calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.arguments } })),
      });
      for (const c of calls) {
        let content: string;
        if (toolCalls >= T2_MAX_TOOL_CALLS) content = `Not run: the limit of ${T2_MAX_TOOL_CALLS} tool calls is reached.`;
        else {
          toolCalls++;
          content = await runTool(c.name, c.arguments);
        }
        messages.push({ role: 'tool', tool_call_id: c.id, content });
      }
    }
  } catch (e) {
    error = methodError(e);
  }

  const done = (x: Omit<MethodOutput, 'calls' | 'tokensIn' | 'tokensOut' | 'usd'>) => m.out({ ...x, trace });
  const fenced = extractCypher(lastText);
  const ok = lastOk as Ran | null;
  if (fenced) {
    if (ok && ok.raw && ok.statement === fenced.trim() && !ok.params) {
      return done({ cypher: fenced, result: await normalizeResult(o.engine, ok.raw), error });
    }
    const prior = failed.get(key(fenced));
    return done({ cypher: fenced, ...(prior ? { execError: prior } : {}), error });
  }
  if (ok && ok.raw) {
    return done({ cypher: ok.statement, ...(ok.params ? { params: ok.params } : {}), result: await normalizeResult(o.engine, ok.raw), error });
  }
  return done({ cypher: null, error });
}
