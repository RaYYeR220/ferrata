import { openAiCompatible, VENICE_BASE_URL, veniceFetch, type LlmClient } from '@ferrata/agent';

export { veniceFetch } from '@ferrata/agent';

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
