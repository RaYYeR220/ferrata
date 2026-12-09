// Flag checking for eval/src/cli.ts: every subcommand knows its flags, so a typo (`report --from-cache`) fails loudly
// instead of being ignored, and a flag that takes a value never swallows the next flag (`--out --fresh`).

interface Spec {
  /** Flags that take a value. */
  value: readonly string[];
  /** Flags that stand alone. */
  bool: readonly string[];
}

const NONE: Spec = { value: [], bool: [] };

export const EVAL_FLAGS: Record<string, Spec> = {
  'fetch-gold': { value: ['--split'], bool: [] },
  pilot: { value: ['--store'], bool: ['--fresh'] },
  run: {
    value: ['--tier', '--method', '--model', '--store', '--limit', '--ids', '--run-tag', '--out', '--concurrency', '--cwd', '--claude', '--relate'],
    bool: ['--record', '--fresh', '--repeat'],
  },
  tune: { value: ['--iter', '--method', '--model', '--store'], bool: ['--fresh'] },
  report: NONE,
  balance: NONE,
};

/** Returns an error message, or null when `args` (the words after the subcommand) are all valid for `cmd`. */
export function checkEvalArgs(cmd: string, args: readonly string[]): string | null {
  const spec = EVAL_FLAGS[cmd];
  if (!spec) return null;
  const valid = [...spec.value.map((f) => `${f} <value>`), ...spec.bool].join(', ') || '(none)';
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith('--')) return `unexpected argument '${a}' for 'eval ${cmd}'. Valid flags: ${valid}`;
    if (spec.bool.includes(a)) continue;
    if (spec.value.includes(a)) {
      const v = args[i + 1];
      if (v === undefined || v.startsWith('--')) return `${a} needs a value${v ? ` (got ${v})` : ''}. Valid flags for 'eval ${cmd}': ${valid}`;
      i++;
      continue;
    }
    return `unknown flag '${a}' for 'eval ${cmd}'${a.includes('=') ? " (write the value as a separate word: --flag value)" : ''}. Valid flags: ${valid}`;
  }
  return null;
}
