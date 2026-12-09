import { Budget, capAnswer, isVenice, openAiCompatible, runFerrata, VENICE_BASE_URL, veniceFetch, type LlmClient } from '@ferrata/agent';
import { Cursor, embed, ensureLedgerSchema, recordWalk, type AnswerResult } from '@ferrata/core';
import { err, jsonSafe, openStore, pagedLine, UsageError, usd } from './common';

export interface AskOptions {
  store?: string;
  model?: string;
  record?: boolean;
  maxSteps?: number;
  /** Hard spend cap for this question, USD. */
  budget?: number;
}

/** Rows `ask` prints of the answer. */
const SHOWN_ROWS = 20;

const DEFAULT_MODEL = 'qwen-4-35b-a3b';

/**
 * The chat client `ask` uses. On Venice its requests carry the eval's small-tier settings (veniceFetch: Venice's
 * system prompt off, thinking off), so `ask` runs the configuration the eval measured.
 */
export function askLlm(o: { baseURL: string; apiKey: string; model: string; fetch?: typeof fetch }): LlmClient {
  const f = isVenice(o.baseURL) ? veniceFetch(o.fetch) : o.fetch;
  return openAiCompatible({ baseURL: o.baseURL, apiKey: o.apiKey, model: o.model, timeoutMs: 60_000, ...(f ? { fetch: f } : {}) });
}

/** `ferrata ask "<question>"`: an LLM walks the graph with the cursor tools; prints steps, Cypher, rows, cost. */
export async function ask(question: string, o: AskOptions): Promise<number> {
  if (!question.trim()) throw new UsageError('give a question: ferrata ask "who owns Wintris Inc.?"');
  const baseURL = process.env.FERRATA_BASE_URL || VENICE_BASE_URL;
  const apiKey = process.env.FERRATA_API_KEY || process.env.VENICE_API_KEY;
  if (!apiKey) throw new UsageError('no API key: set FERRATA_API_KEY (or VENICE_API_KEY for Venice); FERRATA_BASE_URL / FERRATA_MODEL are optional');
  const model = o.model ?? (process.env.FERRATA_MODEL || DEFAULT_MODEL);
  const llm = askLlm({ baseURL, apiKey, model });
  const store = await openStore({ store: o.store, readOnly: !o.record, names: true });
  try {
    if (o.record) await ensureLedgerSchema(store.engine);
    const cursor = new Cursor(store.engine, store.catalog, { goal: question });
    const budget = new Budget(o.budget ?? 0.25);
    err(`asking ${model} at ${baseURL}`);
    const r = await runFerrata({ cursor, llm, goal: question, engine: store.engine, routes: !!o.record, budget, maxSteps: o.maxSteps ?? 20 });

    console.log(`question: ${question}`);
    console.log('steps:');
    if (!r.state.steps.length) console.log('  (none)');
    for (const s of r.state.steps) {
      const args = JSON.stringify(s.args, jsonSafe);
      const tail = s.ok ? (s.frontier != null ? `${s.frontier}${s.frontierCapped ? '+' : ''} nodes` : 'ok') : `REFUSED (${s.refusal ?? 'refused'})`;
      console.log(`  ${s.i}. ${s.op} ${args.length > 100 ? args.slice(0, 99) + '…' : args} -> ${tail}`);
    }
    if (r.answer) {
      console.log('cypher:');
      console.log(r.answer.cypher.replace(/^/gm, '  '));
      console.log(`params: ${JSON.stringify(r.answer.params, jsonSafe)}`);
      if (r.answer.paged) console.log(pagedLine(r.answer.paged));
      const c = capAnswer(r.answer, { rows: SHOWN_ROWS, chars: 6000 });
      console.log(`rows (${c.rowCount}${c.truncated ? ', truncated' : ''}):`);
      for (const row of c.rows) console.log(`  ${JSON.stringify(row, jsonSafe)}`);
      if (c.note) console.log(`  ${c.note}`);
    } else {
      console.log(`no answer: ${r.outcome}${r.error ? ` (${r.error})` : ''}`);
    }
    console.log(`cost: ${usd(r.usd)} (${r.calls} calls, ${r.tokensIn} in / ${r.tokensOut} out tokens, ${(r.ms / 1000).toFixed(1)} s)`);

    if (o.record) {
      let emb: Float32Array | undefined;
      try {
        emb = await embed(question);
      } catch (e) {
        err(`goal embedding unavailable, recording without it: ${e instanceof Error ? e.message : String(e)}`);
      }
      const a: AnswerResult | undefined = r.answer;
      const { walkId } = await recordWalk(
        store.engine,
        {
          goal: question, method: 'ferrata', model, steps: r.state.steps, pattern: r.state.pattern, outcome: r.outcome,
          cypher: a?.cypher, params: a?.params, ...(a?.paged ? { paged: a.paged } : {}), tokensIn: r.tokensIn, tokensOut: r.tokensOut, usd: r.usd, ms: r.ms,
        },
        emb,
      );
      console.log(`recorded walk ${walkId} (not confirmed; no win recorded)`);
    }
    return r.outcome === 'answered' ? 0 : 1;
  } finally {
    await store.close();
  }
}
