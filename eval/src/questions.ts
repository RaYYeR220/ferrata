import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Question } from './types';

export type { Question } from './types';
export type Split = 'test' | 'train-sample';

/** The eval package root (works from src/ and dist/). */
export const evalRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

export function questionsPath(split: Split): string {
  return join(evalRoot, 'questions', `offshoreleaks-${split}.json`);
}

export function goldPath(split: Split): string {
  return join(evalRoot, 'gold', `offshoreleaks-${split}.json`);
}

export function loadQuestions(split: Split): Question[] {
  return JSON.parse(readFileSync(questionsPath(split), 'utf8')) as Question[];
}

/** mulberry32: small deterministic 32-bit PRNG. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fisher-Yates over the id-sorted list with mulberry32(seed); first n items, re-sorted by id. */
export function seededSample<T extends { id: string }>(items: T[], n: number, seed: number): T[] {
  const arr = [...items].sort((a, b) => (a.id < b.id ? -1 : 1));
  const rnd = mulberry32(seed);
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [arr[i], arr[j]] = [arr[j]!, arr[i]!];
  }
  return arr.slice(0, n).sort((a, b) => (a.id < b.id ? -1 : 1));
}

/** Ruling R3: the fixed train subset prompts may be tuned on (gold-ok train-sample questions, seeded). */
export const TUNE_SEED = 20261209;
export const TUNE_SIZE = 30;
export function tuningSubset(questions: Question[], goldOk: Set<string>): Question[] {
  return seededSample(questions.filter((q) => goldOk.has(q.id)), TUNE_SIZE, TUNE_SEED);
}
