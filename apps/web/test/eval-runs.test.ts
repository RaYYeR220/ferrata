import { describe, expect, it } from 'vitest';
import { evalRunOf } from '../src/replay';
import { columnsOf, type ResultsIndex } from '../src/eval/Scoreboard';

describe('eval runs in the workbench', () => {
  it('maps a ledger runId to the results run and question', () => {
    expect(evalRunOf('eval-strong-F-v2.instance_id_31405')).toEqual({ run: 'strong-F.v2', qid: 'instance_id_31405' });
    expect(evalRunOf('eval-strong-F.instance_id_21124')).toEqual({ run: 'strong-F', qid: 'instance_id_21124' });
    expect(evalRunOf('eval-small-F')).toEqual({ run: 'small-F', qid: null });
    expect(evalRunOf('eval-small-F-v2')).toEqual({ run: 'small-F.v2', qid: null });
    // The first FR run ran on the v2 engine and is results/small-FR; the train pass has no Eval-tab view.
    expect(evalRunOf('eval-small-F-v3')).toEqual({ run: 'small-F.v3', qid: null });
    expect(evalRunOf('eval-strong-F-v3.instance_id_1')).toEqual({ run: 'strong-F.v3', qid: 'instance_id_1' });
    expect(evalRunOf('eval-small-FR-v2')).toEqual({ run: 'small-FR', qid: null });
    expect(evalRunOf('eval-small-FR-v2-train')).toBeNull();
    expect(evalRunOf('eval-small-FR-v2-train.instance_id_1')).toBeNull();
    expect(evalRunOf(null)).toBeNull();
    expect(evalRunOf('my-own-run')).toBeNull();
  });

  it('falls back to one column per tier when the index has no columns', () => {
    const data = { runs: [{ name: 'small-F', tier: 'small', method: 'F' }, { name: 'small-T1', tier: 'small', method: 'T1' }] } as unknown as ResultsIndex;
    expect(columnsOf(data)).toEqual([{ key: 'small', label: 'small tier', runs: { F: 'small-F', T1: 'small-T1' } }]);
    const withCols = { runs: [], columns: [{ key: 'v1', label: 'Small · v1', runs: { F: 'small-F' } }] } as unknown as ResultsIndex;
    expect(columnsOf(withCols)[0]!.label).toBe('Small · v1');
  });
});
