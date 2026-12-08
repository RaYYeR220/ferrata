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
