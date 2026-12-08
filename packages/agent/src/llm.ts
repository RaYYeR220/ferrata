import OpenAI from 'openai';

export interface ToolCall { id: string; name: string; arguments: string }
export interface LlmTurn { content: string | null; toolCalls: ToolCall[]; usage: { in: number; out: number } }
export interface LlmClient {
  readonly model: string;
  chat(messages: unknown[], tools: unknown[], opts?: { maxTokens?: number }): Promise<LlmTurn>;
}

export const VENICE_BASE_URL = 'https://api.venice.ai/api/v1';
const DEFAULT_MAX_TOKENS = 800;

/** Any OpenAI-compatible chat endpoint. Temperature 0, one tool call expected per turn. */
export function openAiCompatible(cfg: {
  baseURL?: string;
  apiKey: string;
  model: string;
  toolChoice?: 'required' | 'auto';
}): LlmClient {
  const client = new OpenAI({ baseURL: cfg.baseURL ?? VENICE_BASE_URL, apiKey: cfg.apiKey, maxRetries: 0 });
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
      });
      const msg = res.choices[0]?.message;
      const toolCalls: ToolCall[] = [];
      for (const c of msg?.tool_calls ?? []) {
        if (c.type === 'function') toolCalls.push({ id: c.id, name: c.function.name, arguments: c.function.arguments });
      }
      return {
        content: msg?.content ?? null,
        toolCalls,
        usage: { in: res.usage?.prompt_tokens ?? 0, out: res.usage?.completion_tokens ?? 0 },
      };
    },
  };
}
