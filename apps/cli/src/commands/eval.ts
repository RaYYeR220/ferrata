import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { UsageError } from './common';
import { repoRootOrNull } from '../ui/repo';

export const EVAL_COMMANDS = ['fetch-gold', 'pilot', 'run', 'report', 'tune', 'balance'] as const;

/**
 * `ferrata eval <fetch-gold|pilot|run|report|tune|balance> [...]`. The eval's CLI (eval/src/cli.ts) is a script that runs on
 * import, so this spawns it under tsx with the repo's eval tsconfig and passes the arguments through verbatim
 * (--tier, --method, --model, --store, --record, --fresh, --limit ...). Needs the repo checkout and `npm ci`.
 */
export function evalCommand(args: string[]): Promise<number> {
  const [sub] = args;
  if (!sub || !(EVAL_COMMANDS as readonly string[]).includes(sub)) {
    throw new UsageError(`usage: ferrata eval <${EVAL_COMMANDS.join('|')}> [--tier small|strong] [--method T1|T2|F|FR] [--store dir] [--record] [--fresh]`);
  }
  const root = repoRootOrNull();
  if (!root) throw new UsageError('`ferrata eval` runs only from a Ferrata repo checkout (the repo root could not be confirmed from this install); nothing was run');
  const script = join(root, 'eval', 'src', 'cli.ts');
  if (!existsSync(script)) throw new UsageError(`eval/src/cli.ts not found under ${root}; \`ferrata eval\` runs from a repo checkout`);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', script, ...args], {
      cwd: root,
      stdio: 'inherit',
      env: { ...process.env, RELATE_TELEMETRY: '0', TSX_TSCONFIG_PATH: join(root, 'eval', 'tsconfig.json') },
    });
    child.on('error', reject);
    child.on('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
}
