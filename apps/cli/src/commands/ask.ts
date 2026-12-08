import { Budget, capAnswer, openAiCompatible, runFerrata, VENICE_BASE_URL } from '@ferrata/agent';
import { Cursor, embed, ensureLedgerSchema, recordWalk, type AnswerResult } from '@ferrata/core';
import { err, jsonSafe, openStore, pagedLine, UsageError, usd } from './common';

export interface AskOptions {
  store?: string;
  model?: string;
  record?: boolean;
  maxSteps?: number;
  /** Hard spend cap for this question, USD. */
  budget?: number;
  rows?: number;
}

const DEFAULT_MODEL = 'qwen-4-35b-a3b';

/** `ferrata ask "<question>"`: an LLM walks the graph with the cursor tools; prints steps, Cypher, rows, cost. */
export async function ask(question: string, o: AskOptions): Promise<number> {
  if (!question.trim()) throw new UsageError('give a question: ferrata ask "who owns Wintris Inc.?"');
  const baseURL = process.env.FERRATA_BASE_URL || VENICE_BASE_URL;
  const apiKey = process.env.FERRATA_API_KEY || process.env.VENICE_API_KEY;
  if (!apiKey) throw new UsageError('no API key: set FERRATA_API_KEY (or VENICE_API_KEY for Venice); FERRATA_BASE_URL / FERRATA_MODEL are optional');
  const model = o.model ?? (process.env.FERRATA_MODEL || DEFAULT_MODEL);
  const llm = openAiCompatible({ baseURL, apiKey, model, timeoutMs: 60_000 });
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
      const c = capAnswer(r.answer, { rows: o.rows ?? 20, chars: 6000 });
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
