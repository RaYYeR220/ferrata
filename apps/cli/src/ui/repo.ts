import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

let cached: string | null | undefined;
const here = () => dirname(fileURLToPath(import.meta.url));

/**
 * The monorepo root, found only from this module's own install location (never the cwd): the nearest directory above
 * it whose package.json is ferrata-monorepo AND that holds scripts/clean-store.mjs. Null when it cannot be confirmed,
 * so nothing is ever run from an untrusted working directory.
 */
export function repoRootOrNull(): string | null {
  if (cached !== undefined) return cached;
  for (let d = here(); ; ) {
    const p = join(d, 'package.json');
    if (existsSync(p) && existsSync(join(d, 'scripts', 'clean-store.mjs'))) {
      try {
        if ((JSON.parse(readFileSync(p, 'utf8')) as { name?: string }).name === 'ferrata-monorepo') return (cached = d);
      } catch {
        /* not ours */
      }
    }
    const up = dirname(d);
    if (up === d) return (cached = null);
    d = up;
  }
}

/**
 * Like repoRootOrNull, but unconfirmed yields a path that does not exist, so `existsSync(join(root, ...))` guards
 * (clean-store, web dir) fail closed instead of looking in the cwd.
 */
export function repoRoot(): string {
  return repoRootOrNull() ?? join(here(), '.ferrata-repo-not-found');
}
