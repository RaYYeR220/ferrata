import { Command, CommanderError, InvalidArgumentError } from 'commander';
import { describeError, err, UsageError } from './commands/common';
import { loadDotEnv } from './env';

const FULL_NOTE = 'Default store: <repo>/stores/offshoreleaks (open takes ~30 s, ~8.3 GB RAM at peak). stores/offshoreleaks-slice is the low-RAM fallback.';
const storeOpt = '--store <dir>';
const storeDesc = 'store directory (default: <repo>/stores/offshoreleaks; stores/offshoreleaks-slice for low RAM)';

/** A number option: anything else is a usage error (exit 2) naming the option. */
const numberOpt = (name: string, o: { int?: boolean; min: number; minText: string }) => (v: string): number => {
  const n = Number(v);
  if (v.trim() === '' || !Number.isFinite(n) || (o.int && !Number.isInteger(n)) || n < o.min) {
    throw new InvalidArgumentError(`${name} must be ${o.int ? 'a whole number' : 'a number'} ${o.minText}, got ${JSON.stringify(v)}`);
  }
  return n;
};
const stepsOpt = numberOpt('--max-steps', { int: true, min: 1, minText: '>= 1' });
const budgetOpt = numberOpt('--budget', { min: Number.MIN_VALUE, minText: '> 0 (USD)' });
const topOpt = numberOpt('--top', { int: true, min: 1, minText: '>= 1' });

/** The `ferrata` command tree. Commands load their code on use, so --help stays instant. */
export function buildProgram(run: (code: number) => void, argv: string[] = []): Command {
  const program = new Command('ferrata')
    .description(`A graph-walking cursor for AI agents over Relate.\n${FULL_NOTE}`)
    .version('0.1.0')
    .exitOverride()
    .showHelpAfterError('(ferrata <command> --help for usage)');

  const act = <A extends unknown[]>(fn: (...a: A) => Promise<number>) => async (...a: A) => run(await fn(...a));

  program
    .command('build')
    .description('prepare a pulled store: indexes, catalog, ledger schema (opens it writable)')
    .option(storeOpt, storeDesc)
    .action(act(async (o: { store?: string }) => (await import('./commands/build')).build(o)));

  program
    .command('ask')
    .description('an LLM walks the graph to answer a question; prints steps, Cypher, rows, cost')
    .argument('<question>', 'the question, in quotes')
    .option(storeOpt, storeDesc)
    .option('--model <id>', 'model id (env FERRATA_MODEL; default qwen-4-35b-a3b)')
    .option('--record', 'record the walk in the store ledger (never counts as a win)')
    .option('--max-steps <n>', 'step cap (default 20)', stepsOpt)
    .option('--budget <usd>', 'hard spend cap for this question, USD (default 0.25)', budgetOpt)
    .addHelpText('after', '\nEnv: FERRATA_BASE_URL (default https://api.venice.ai/api/v1), FERRATA_API_KEY (default VENICE_API_KEY), FERRATA_MODEL.')
    .action(act(async (q: string, o) => (await import('./commands/ask')).ask(q, { store: o.store, model: o.model, record: o.record, maxSteps: o.maxSteps, budget: o.budget })));

  program
    .command('walk')
    .description('interactive walk: numbered menu, f <key> <op> <value>, find, focus, back, answer')
    .option(storeOpt, storeDesc)
    .option('--goal <text>', 'what you are looking for (ranks sample names)')
    .option('--record', 'record the answered walk in the store ledger')
    .action(act(async (o) => (await import('./commands/walk')).walk(o)));

  program
    .command('mcp')
    .description('MCP server (stdio or HTTP) for any MCP client')
    .option(storeOpt, storeDesc)
    .option('--http <port>', 'serve streamable HTTP on 127.0.0.1:<port> instead of stdio')
    .option('--record', 'open the store writable and record walks')
    .action(act(async (o) => (await import('./commands/mcp')).mcp(o)));

  program
    .command('ui')
    .description('the web app and a local engine on 127.0.0.1')
    .option(storeOpt, storeDesc)
    .option('--port <port>', 'port', '7400')
    .option('--record', 'open the store writable and accept ledger writes')
    .action(act(async (o) => (await import('./commands/ui')).ui(o)));

  program
    .command('eval')
    .description('run the eval: fetch-gold | pilot | run | report | tune | balance (spawns eval/src/cli.ts under tsx)')
    .argument('<subcommand>', 'fetch-gold | pilot | run | report | tune | balance')
    .argument('[args...]', 'passed through: --tier small|strong --method T1|T2|F|FR --model --store --record --fresh --limit --ids --out <file> --run-tag <tag> --concurrency <n>')
    .allowUnknownOption()
    .helpOption('-h, --help')
    .action(act(async (sub: string, rest: string[]) => (await import('./commands/eval')).evalCommand([sub, ...rest])));

  program
    .command('routes')
    .description('list recorded routes, most confirmed wins first')
    .option(storeOpt, storeDesc)
    .option('--top <n>', 'how many', topOpt, 20)
    .option('--json', 'machine-readable output')
    .action(act(async (o) => (await import('./commands/routes')).routes(o)));

  program
    .command('seed')
    .description('cut the browser seed slice and the slice store out of the full store')
    .option(storeOpt, storeDesc)
    .option('--out <dir>', 'seed directory (default apps/web/public/seed)')
    .option('--slice <dir>', 'slice store directory (default stores/offshoreleaks-slice)')
    .option('--top <n>', 'top intermediaries to consider (default 300)', (v) => Number(v))
    .action(
      act(async (o) => {
        process.env.RELATE_TELEMETRY = '0';
        let mod: typeof import('./commands/seed');
        try {
          mod = await import('./commands/seed');
        } catch (e) {
          err(`ferrata seed is not available in this build: ${e instanceof Error ? e.message.slice(0, 200) : String(e)}`);
          return 2;
        }
        try {
          const r = await mod.exportSeed({ store: o.store, out: o.out, sliceStore: o.slice, top: o.top });
          console.log(JSON.stringify(r, null, 2));
          return 0;
        } catch (e) {
          if (e instanceof mod.SeedCapError) throw new Error(`cap exceeded: ${e.message}`);
          if (e instanceof mod.SeedStoryError) throw new Error(`story check failed: ${e.message}`);
          throw e;
        }
      }),
    );

  strictFlags(program, argv);
  return program;
}

/**
 * Hardens every subcommand: an unknown flag fails with the command's valid flags listed, and a flag that takes a value
 * never accepts another flag as that value (`--out --record` is an error, not a file named "--record").
 */
function strictFlags(program: Command, argv: string[]): void {
  // configureOutput is shared by all commands, so the failing command is found from the arguments.
  const listed = new Map<string, string[]>();
  for (const cmd of program.commands) {
    const flags = cmd.options.map((o) => o.flags.replace(/\s+/g, ' ')).concat('-h, --help');
    for (const o of cmd.options) {
      if (!o.required) continue;
      const parse = o.parseArg;
      o.argParser((v: string, prev: unknown) => {
        if (/^--[^\s]/.test(v)) throw new InvalidArgumentError(`${o.long ?? o.flags} needs a value, got the flag ${v}`);
        return parse ? parse(v, prev) : v;
      });
    }
    // eval passes its arguments to eval/src/cli.ts, which checks them against its own per-subcommand flag list.
    if (cmd.name() !== 'eval') listed.set(cmd.name(), flags);
  }
  const name = argv.find((a) => listed.has(a));
  if (!name) return;
  program.configureOutput({
    outputError: (str, write) => {
      write(/unknown option/.test(str) ? `${str.replace(/\n$/, '')}\n  valid flags for 'ferrata ${name}': ${listed.get(name)!.join(' | ')}\n` : str);
    },
  });
}

/** Runs the CLI; returns the process exit code. */
export async function main(argv: string[]): Promise<number> {
  let code = 0;
  try {
    loadDotEnv();
  } catch (e) {
    err(`ferrata: could not read .env: ${e instanceof Error ? e.message.split(/\r?\n/)[0] : String(e)}`);
    return 2;
  }
  const program = buildProgram((c) => (code = c), argv);
  try {
    await program.parseAsync(argv, { from: 'user' });
    return code;
  } catch (e) {
    if (e instanceof CommanderError) return e.exitCode === 0 ? 0 : 2;
    const d = describeError(e);
    err(`ferrata: ${d.message}`);
    if (process.env.FERRATA_DEBUG && e instanceof Error && e.stack) err(e.stack);
    return d.code;
  }
}

export { UsageError };
