import { openAiCompatible, VENICE_BASE_URL, type LlmClient } from '@ferrata/agent';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const RETRY_STATUS = new Set([429, 502, 503, 504]);

/**
 * The fetch the small tier uses for Venice:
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

export function veniceLlm(o: { model: string; apiKey: string; toolChoice?: 'auto' | 'required'; timeoutMs?: number }): LlmClient {
  return openAiCompatible({
    baseURL: VENICE_BASE_URL,
    apiKey: o.apiKey,
    model: o.model,
    toolChoice: o.toolChoice ?? 'required',
    timeoutMs: o.timeoutMs ?? 120_000,
    fetch: veniceFetch(),
  });
}

/** The API key, from the environment only. */
export function veniceKey(): string {
  const k = process.env.VENICE_API_KEY?.trim();
  if (!k) throw new Error('VENICE_API_KEY is not set');
  return k;
}

/** The key's USD balance (free endpoint), or null when it cannot be read. */
export async function veniceBalance(apiKey: string): Promise<number | null> {
  try {
    const res = await fetch(`${VENICE_BASE_URL}/api_keys/rate_limits`, { headers: { Authorization: `Bearer ${apiKey}` } });
    if (!res.ok) return null;
    const j = (await res.json()) as { data?: { balances?: { USD?: number } } };
    return typeof j.data?.balances?.USD === 'number' ? j.data.balances.USD : null;
  } catch {
    return null;
  }
}
