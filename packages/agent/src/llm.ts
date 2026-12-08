import OpenAI from 'openai';

export interface ToolCall { id: string; name: string; arguments: string }
export interface LlmTurn { content: string | null; toolCalls: ToolCall[]; usage: { in: number; out: number } }
export interface LlmClient {
  readonly model: string;
  chat(messages: unknown[], tools: unknown[], opts?: { maxTokens?: number; signal?: AbortSignal }): Promise<LlmTurn>;
}

export const VENICE_BASE_URL = 'https://api.venice.ai/api/v1';
const DEFAULT_MAX_TOKENS = 800;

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
