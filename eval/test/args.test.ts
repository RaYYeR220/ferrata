import { describe, expect, it } from 'vitest';
import { checkEvalArgs } from '../src/args';

describe('checkEvalArgs', () => {
  it('accepts the documented invocations', () => {
    expect(checkEvalArgs('report', [])).toBeNull();
    expect(checkEvalArgs('balance', [])).toBeNull();
    expect(checkEvalArgs('run', ['--tier', 'small', '--method', 'F', '--record', '--fresh', '--limit', '5', '--run-tag', 'a', '--out', 'x.jsonl'])).toBeNull();
    expect(checkEvalArgs('run', ['--tier', 'strong', '--method', 'T2', '--concurrency', '3', '--ids', 'a,b'])).toBeNull();
    expect(checkEvalArgs('pilot', ['--store', 'd', '--fresh'])).toBeNull();
    expect(checkEvalArgs('fetch-gold', ['--split', 'test'])).toBeNull();
    expect(checkEvalArgs('tune', ['--iter', '2', '--method', 'F,T1'])).toBeNull();
  });

  it('rejects an unknown flag and lists the valid ones', () => {
    const m = checkEvalArgs('report', ['--from-cache'])!;
    expect(m).toContain("unknown flag '--from-cache' for 'eval report'");
    expect(m).toContain('(none)');
    const r = checkEvalArgs('run', ['--tier', 'small', '--frsh'])!;
    expect(r).toContain("unknown flag '--frsh'");
    expect(r).toContain('--run-tag <value>');
    expect(r).toContain('--record');
  });

  it('rejects a flag as the value of a value flag, or a missing value', () => {
    for (const flag of ['--out', '--store', '--model', '--limit', '--ids', '--run-tag', '--tier', '--method']) {
      expect(checkEvalArgs('run', [flag, '--fresh']), flag).toContain(`${flag} needs a value (got --fresh)`);
      expect(checkEvalArgs('run', ['--fresh', flag]), flag).toContain(`${flag} needs a value`);
    }
  });

  it('rejects stray words and --flag=value', () => {
    expect(checkEvalArgs('run', ['extra'])).toContain("unexpected argument 'extra'");
    expect(checkEvalArgs('run', ['--out=x'])).toContain('separate word');
  });
});
