import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

let cached: string | undefined;

/**
 * The monorepo root: the nearest directory above this module whose package.json is ferrata-monorepo, so default
 * paths (stores/, apps/web/) hold from src, from a build, and from any working directory. Else the cwd.
 */
export function repoRoot(): string {
  if (cached) return cached;
  let d = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const p = join(d, 'package.json');
    if (existsSync(p)) {
      try {
        if ((JSON.parse(readFileSync(p, 'utf8')) as { name?: string }).name === 'ferrata-monorepo') return (cached = d);
      } catch {
        /* not ours */
      }
    }
    const up = dirname(d);
    if (up === d) return (cached = process.cwd());
    d = up;
  }
}
