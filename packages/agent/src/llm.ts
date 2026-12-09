import OpenAI from 'openai';

export interface ToolCall { id: string; name: string; arguments: string }
export interface LlmTurn { content: string | null; toolCalls: ToolCall[]; usage: { in: number; out: number } }
export interface LlmClient {
  readonly model: string;
  chat(messages: unknown[], tools: unknown[], opts?: { maxTokens?: number; signal?: AbortSignal }): Promise<LlmTurn>;
}

export const VENICE_BASE_URL = 'https://api.venice.ai/api/v1';
const DEFAULT_MAX_TOKENS = 800;

/** True when the base URL is Venice's API, whose requests then go through veniceFetch. */
export function isVenice(baseURL: string): boolean {
  try {
    return new URL(baseURL).hostname === new URL(VENICE_BASE_URL).hostname;
  } catch {
    return false;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const RETRY_STATUS = new Set([429, 502, 503, 504]);

/**
 * The fetch for Venice, the same for the eval's small tier and `ferrata ask`:
 * - an empty tool list is dropped with its tool_choice (T1 sends no tools);
 * - Venice's own system prompt is turned off, so every method sees only its own prompt;
 * - thinking is turned off for reasoning models (one setting for every method; otherwise a reasoning model
 *   spends the 800-token reply budget on hidden reasoning);
 * - HTTP 429 (rate limit) and 502/503/504 (gateway errors: no completion came back, so nothing was billed) are
 *   retried with backoff. Nothing else is retried: a paid request that timed out is not sent again.
 */
export function veniceFetch(inner: typeof fetch = fetch, o: { retries?: number; backoffMs?: number } = {}): typeof fetch {
  const retries = o.retries ?? 5;
  const backoff = o.backoffMs ?? 2000;
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    let body = init?.body;
    if (typeof body === 'string' && body.startsWith('{')) {
      const j = JSON.parse(body) as Record<string, unknown>;
      if (Array.isArray(j.tools) && j.tools.length === 0) {
        delete j.tools;
        delete j.tool_choice;
      }
      if ('messages' in j) {
        j.venice_parameters = { include_venice_system_prompt: false, disable_thinking: true, ...((j.venice_parameters as object) ?? {}) };
      }
      body = JSON.stringify(j);
    }
    for (let attempt = 0; ; attempt++) {
      const res = await inner(input, { ...init, body });
      if (!RETRY_STATUS.has(res.status) || attempt >= retries) return res;
      const after = Number(res.headers.get('retry-after'));
      await sleep(Number.isFinite(after) && after > 0 ? after * 1000 : backoff * 2 ** attempt);
    }
  }) as typeof fetch;
}

/** Any OpenAI-compatible chat endpoint. Temperature 0, one tool call expected per turn. */
export function openAiCompatible(cfg: {
  baseURL?: string;
  apiKey: string;
  model: string;
  toolChoice?: 'required' | 'auto';
  /** Per-request timeout. Default 60 s. */
  timeoutMs?: number;
  /** Test seam. */
  fetch?: typeof fetch;
}): LlmClient {
  const client = new OpenAI({ baseURL: cfg.baseURL ?? VENICE_BASE_URL, apiKey: cfg.apiKey, maxRetries: 0, timeout: cfg.timeoutMs ?? 60_000, fetch: cfg.fetch });
  return {
    model: cfg.model,
    async chat(messages, tools, opts) {
      const res = await client.chat.completions.create({
        model: cfg.model,
        messages: messages as OpenAI.Chat.ChatCompletionMessageParam[],
        tools: tools as OpenAI.Chat.ChatCompletionTool[],
        tool_choice: cfg.toolChoice ?? 'required',
        temperature: 0,
        max_tokens: opts?.maxTokens ?? DEFAULT_MAX_TOKENS,
      }, opts?.signal ? { signal: opts.signal } : undefined);
      const msg = res.choices[0]?.message;
      const toolCalls: ToolCall[] = [];
      for (const c of msg?.tool_calls ?? []) {
        if (c.type === 'function') toolCalls.push({ id: c.id, name: c.function.name, arguments: c.function.arguments });
      }
      let usage = { in: res.usage?.prompt_tokens ?? 0, out: res.usage?.completion_tokens ?? 0 };
      if (!res.usage) {
        // No usage reported: estimate from characters (~4 per token) so the budget still moves.
        usage = {
          in: Math.ceil(JSON.stringify(messages).length / 4),
          out: Math.ceil(((msg?.content ?? '').length + toolCalls.reduce((n, c) => n + c.name.length + c.arguments.length, 0)) / 4),
        };
        console.warn(`[ferrata] ${cfg.model}: response had no usage; estimated ${usage.in} in / ${usage.out} out`);
      }
      return { content: msg?.content ?? null, toolCalls, usage };
    },
  };
}
