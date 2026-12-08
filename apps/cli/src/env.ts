import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { repoRootOrNull } from './ui/repo';

/**
 * Loads `<repo>/.env` (copied from .env.example) into process.env, if there is one. Variables already set win. Only the
 * repo root found from this install is read, never the current directory: a `.env` planted in an untrusted cwd could
 * point FERRATA_BASE_URL somewhere else and collect the API key. Returns the file it loaded, or null.
 */
export function loadDotEnv(root: string | null = repoRootOrNull()): string | null {
  if (!root || typeof process.loadEnvFile !== 'function') return null;
  const file = join(root, '.env');
  if (!existsSync(file)) return null;
  process.loadEnvFile(file);
  return file;
}
