import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ANSWER_SHAPE, type Budget, type LlmClient } from '@ferrata/agent';
import { evalRoot } from '../questions';
import { extractCypher, Meter, methodError, type MethodOutput } from './common';

/** Neo4j's text2cypher instruction, a line asking for a fenced block (so the query can be read back), and the shared answer-shape line (R2). */
export const T1_INSTRUCTION = [
  'Generate Cypher statement to query a graph database.',
  'Use only the provided relationship types and properties in the schema.',
  'Do not use any other relationship types or properties that are not provided.',
  'Reply with exactly one Cypher statement in a ```cypher fenced block.',
  ANSWER_SHAPE,
].join('\n');
export const T1_QUESTION_SLOT = '{question}';
const MAX_TOKENS = 800;

export const t1PromptPath = (): string => join(evalRoot, 'prompts', 't1.txt');

/** The T1 prompt template (instruction + the dataset's schema + a `{question}` slot). */
export function loadT1Prompt(file = t1PromptPath()): string {
  const t = readFileSync(file, 'utf8');
  if (!t.includes(T1_QUESTION_SLOT)) throw new Error(`${file} has no ${T1_QUESTION_SLOT} slot`);
  return t;
}

export function t1Prompt(template: string, question: string): string {
  const i = template.lastIndexOf(T1_QUESTION_SLOT);
  return template.slice(0, i) + question + template.slice(i + T1_QUESTION_SLOT.length);
}

/** T1, one-shot text2cypher: one call with the dataset schema and the question; the reply's Cypher is run once. */
export async function runT1(o: { question: string; llm: LlmClient; budget: Budget; template: string }): Promise<MethodOutput> {
  const m = new Meter(o.llm, o.budget);
  try {
    const turn = await m.chat([{ role: 'user', content: t1Prompt(o.template, o.question) }], [], MAX_TOKENS);
    return m.out({ cypher: extractCypher(turn.content) });
  } catch (e) {
    return m.out({ cypher: null, error: methodError(e) });
  }
}
