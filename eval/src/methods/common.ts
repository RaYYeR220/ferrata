import { BudgetExceeded, type Budget, type LlmClient, type LlmTurn } from '@ferrata/agent';
import type { NormalizedResult } from '../exec';

/** What a method hands back to the runner. */
export interface MethodOutput {
  /** The final query, or null when the method produced none. */
  cypher: string | null;
  params?: Record<string, unknown>;
  /** The query's normalized result, when the method already ran it (Ferrata's answer, T2's last read). */
  result?: NormalizedResult;
  /** The query's run error, when the method already ran it. */
  execError?: string;
  calls: number;
  tokensIn: number;
  tokensOut: number;
  usd: number;
  /** 'budget' when the shared cap stopped the method; `llm: …` / `agent: …` for other failures. */
  error?: string;
  /** What the method did, step by step (tool calls), for diagnosis. */
  trace?: unknown[];
}

/** Counters for one question's paid calls. */
export class Meter {
  calls = 0;
  tokensIn = 0;
  tokensOut = 0;
  usd = 0;
  constructor(
    private readonly llm: LlmClient,
    private readonly budget: Budget,
  ) {}

  /**
   * One paid chat call: refused before paying when its worst case would pass the cap, charged after.
   * Throws BudgetExceeded (the runner marks the question `budget`), or the client's own error.
   */
  async chat(messages: unknown[], tools: unknown[], maxTokens: number): Promise<LlmTurn> {
    const promptChars = JSON.stringify(messages).length + JSON.stringify(tools).length;
    this.budget.assertAvailable(this.llm.model, { in: Math.ceil(promptChars / 4), out: maxTokens });
    const turn = await this.llm.chat(messages, tools, { maxTokens });
    this.calls++;
    this.tokensIn += turn.usage.in;
    this.tokensOut += turn.usage.out;
    try {
      this.usd += this.budget.charge(this.llm.model, turn.usage);
    } catch (e) {
      if (e instanceof BudgetExceeded) this.usd += e.cost;
      throw e;
    }
    return turn;
  }

  out(o: Omit<MethodOutput, 'calls' | 'tokensIn' | 'tokensOut' | 'usd'>): MethodOutput {
    return { ...o, calls: this.calls, tokensIn: this.tokensIn, tokensOut: this.tokensOut, usd: this.usd };
  }
}

/** Maps a thrown error to the candidate's `error`. */
export function methodError(e: unknown): string {
  if (e instanceof BudgetExceeded) return 'budget';
  const msg = e instanceof Error ? e.message : String(e);
  return /^budget exceeded/.test(msg) ? 'budget' : `llm: ${msg}`;
}

const CYPHER_START = /^\s*(MATCH|OPTIONAL\s+MATCH|WITH|UNWIND|CALL|RETURN|PROFILE|EXPLAIN)\b/i;

/**
 * The Cypher in a model's reply: the last ```cypher (or bare ```) fenced block; else the whole reply when it
 * reads as a bare query. Null when there is none.
 */
export function extractCypher(text: string | null | undefined): string | null {
  if (!text) return null;
  const blocks = [...text.matchAll(/```[ \t]*([A-Za-z0-9_-]*)[ \t]*\r?\n([\s\S]*?)```/g)];
  const fenced = blocks.filter((m) => !m[1] || /^(cypher|neo4j|sql)$/i.test(m[1]));
  const pick = fenced.length ? fenced[fenced.length - 1]! : null;
  if (pick) {
    const q = pick[2]!.trim();
    return q.length ? q : null;
  }
  const bare = text.trim().replace(/^`|`$/g, '').trim();
  return CYPHER_START.test(bare) ? bare : null;
}
