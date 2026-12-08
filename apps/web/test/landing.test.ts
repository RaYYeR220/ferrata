// The landing's numbers: data.json must stay what Ferrata's compiler and the workbench produce, and add up.
import { describe, expect, it } from 'vitest';
import { compile, type AnswerSpec, type Pattern } from '@ferrata/core';
import data from '../src/landing/data.json';
import { evalHeadline } from '../src/landing/eval';
import { countSpec } from '../src/walk';

describe('landing data', () => {
  const walk = data.walk;

  it('the hero shows exactly what compile() emits for the walk, params apart', () => {
    const out = compile(walk.pattern as Pattern, walk.spec as AnswerSpec);
    expect(out.cypher).toBe(walk.cypher);
    expect(out.params).toEqual(walk.params);
    expect(walk.cypher).not.toMatch(/'BVI'|'Shelf company'|MOSSACK/);
    expect(Object.values(walk.params)).toEqual(['MOSSACK FONSECA & CO.', 'Panama', 'BVI', 'Shelf company']);
  });

  it('every fork is the same walk stopped at another jurisdiction, compiled the same way', () => {
    expect(walk.forks.map((f) => f.code)).toEqual(walk.jurisdictions.map((j) => j.value));
    for (const f of walk.forks) {
      const out = compile(f.pattern as Pattern, countSpec(f.pattern as Pattern));
      expect(out.cypher).toBe(f.cypher);
      expect(out.params).toEqual(f.params);
      expect(f.count).toBe(walk.jurisdictions.find((j) => j.value === f.code)!.count);
      expect(f.profile.dbHits).toBeGreaterThan(0);
    }
  });

  it('the narrowing adds up', () => {
    expect(walk.sizes).toEqual([26768, 1, 4364, 1372, 612, 3]);
    expect(walk.jurisdictions.reduce((a, j) => a + j.count, 0)).toBe(walk.sizes[2]);
    expect(walk.statuses.reduce((a, j) => a + j.count, 0)).toBe(walk.sizes[3]);
    expect(walk.statuses.find((s) => s.value === 'Shelf company')!.count).toBe(walk.sizes[4]);
    expect(walk.officers).toEqual([
      { name: 'FIRST SHAREHOLDERS LIMITED', companies: 363 },
      { name: 'CUSTODIAN LTD.', companies: 5 },
      { name: 'CONSTANT LTD.', companies: 1 },
    ]);
    expect(walk.profile.dbHits).toBeGreaterThan(0);
    expect(walk.profile.ms).toBeGreaterThan(0);
  });

  it('the jurisdiction field accounts for every Entity', () => {
    const g = data.graph;
    const drawn = g.jurisdictions.reduce((a, j) => a + j.count, 0);
    expect(drawn + g.elsewhere.total).toBe(g.entities);
    expect(new Set(g.jurisdictions.map((j) => j.code)).size).toBe(20);
    // XXX is not a place: it is labelled as no jurisdiction recorded.
    const xxx = g.jurisdictions.find((j) => j.code === 'XXX')!;
    expect(xxx).toMatchObject({ unknown: true, name: 'undetermined' });
    // Mossack Fonseca's islands are drawn (all but CYP and the long tail).
    const codes = new Set(g.jurisdictions.map((j) => j.code));
    expect(walk.jurisdictions.slice(0, 10).filter((j) => !codes.has(j.value)).map((j) => j.value)).toEqual(['CYP']);
  });
});

describe('landing eval slot', () => {
  const m = (accuracy: number, missing = 0, hallucinationRate = 0) => ({ setSize: 95, missing, scored: 95 - missing, accuracy, hallucinationRate });

  it('is pending without a summary, without results, or with an unfinished run', () => {
    expect(evalHeadline(null)).toBeNull();
    expect(evalHeadline({ results: {} })).toBeNull();
    expect(evalHeadline({ results: { 'small-F': { split: 'test', headline: m(0.5) } } })).toBeNull();
    expect(
      evalHeadline({ results: { 'small-F': { split: 'test', headline: m(0.5, 3) }, 'small-T1': { split: 'test', headline: m(0.4) } } }),
    ).toBeNull();
  });

  it('reads both runs of one tier, never a train split', () => {
    const summary = {
      results: {
        'small-F-train': { split: 'train-sample', headline: m(0.9) },
        'small-F': { split: 'test', headline: m(0.62, 0, 0) },
        'small-T1': { split: 'test', headline: m(0.41, 0, 0.12) },
        'small-T2': { split: 'test', headline: m(0.47) },
      },
    };
    expect(evalHeadline(summary)).toEqual({
      tier: 'small',
      questions: 95,
      walked: 0.62,
      oneShot: 0.41,
      agentic: 0.47,
      walkedOffSchema: 0,
      oneShotOffSchema: 0.12,
    });
  });
});
