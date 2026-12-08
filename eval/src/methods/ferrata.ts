import { runFerrata, type AgentResult, type Budget, type LlmClient } from '@ferrata/agent';
import { Cursor, type Catalog, type Engine, type NameIndex } from '@ferrata/core';
import { errText, normalizeResult } from '../exec';
import type { MethodOutput } from './common';

export interface FerrataOutput extends MethodOutput {
  outcome: AgentResult['outcome'];
  agent: AgentResult;
}

/** The answer's rows keyed by column; falls back to the row's own keys if the compiled aliases do not match. */
function columnsOf(a: NonNullable<AgentResult['answer']>): string[] {
  const first = a.rows[0];
  if (!first || a.columns.every((c) => c in first)) return a.columns;
  return Object.keys(first);
}

/**
 * F / FR: the Ferrata cursor agent. The candidate is exactly what answer() compiled and ran; a walk that never
 * answers has no candidate. Each question gets a fresh cursor on the shared, pre-built name index.
 */
export async function runFerrataMethod(o: {
  question: string;
  llm: LlmClient;
  budget: Budget;
  engine: Engine;
  catalog: Catalog;
  names?: NameIndex;
  routes: boolean;
  maxSteps?: number;
}): Promise<FerrataOutput> {
  const cursor = new Cursor(o.engine, o.catalog, { goal: o.question, names: o.names });
  const r = await runFerrata({
    cursor,
    llm: o.llm,
    goal: o.question,
    maxSteps: o.maxSteps,
    routes: o.routes,
    engine: o.routes ? o.engine : undefined,
    budget: o.budget,
  });
  const base = { calls: r.calls, tokensIn: r.tokensIn, tokensOut: r.tokensOut, usd: r.usd, outcome: r.outcome, agent: r };
  const error = r.outcome === 'error' ? (/^budget exceeded/.test(r.error ?? '') ? 'budget' : `agent: ${r.error ?? 'error'}`) : undefined;
  if (r.outcome !== 'answered' || !r.answer) return { ...base, cypher: null, ...(error ? { error } : {}) };
  const a = r.answer;
  try {
    const rows = await normalizeResult(o.engine, { columns: columnsOf(a), rows: a.rows });
    // Paged: the answer was over the value limit and read in pages (the same fallback T1/T2 get in runQuery).
    const result = a.paged ? { ...rows, paged: { ...a.paged, cypher: a.cypher } } : rows;
    return { ...base, cypher: a.cypher, params: a.params, result };
  } catch (e) {
    return { ...base, cypher: a.cypher, params: a.params, execError: errText(e) };
  }
}
