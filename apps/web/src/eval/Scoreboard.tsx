// The eval scoreboard: Neo4j's 115 offshoreleaks test questions as tiles, three marks each (the walked cursor,
// one-shot text2cypher, agentic text2cypher with read_cypher), filters by hop count, totals per method, and the
// schema-impossible tally for the baselines. Rendered from eval/results, copied into the build. Whatever has not
// run shows as pending; no number here is ever filled in by hand.
import { useMemo, useState } from 'react';
import { n0 } from '../format';

export interface Metrics {
  setSize: number;
  n: number;
  scored: number;
  correct: number;
  accuracy: number | null;
  produced: number;
  hallucinated: number;
  hallucinationRate: number | null;
  invalid: number;
  empty: number;
  meanTokensIn: number | null;
  meanUsd: number | null;
  totalUsd: number;
}

/** Per question: c correct (null = unverifiable), r reason, p produced a query, v violations, e error kind. */
export interface Verdict {
  c: boolean | null;
  r: string | null;
  p: boolean;
  v: number;
  e: string | null;
}

export interface Run {
  name: string;
  tier: string;
  method: 'T1' | 'T2' | 'F' | 'FR';
  models: string[];
  headline: Metrics | null;
  goldOk: Metrics | null;
  byQ: Record<string, Verdict>;
}

export interface ResultsIndex {
  generatedAt: string;
  summaryAt: string | null;
  sets: { headline: number; goldOk: number } | null;
  questions: { id: string; q: string; hops: number; gold: string | null; headline: boolean }[];
  runs: Run[];
}

/** The three marks per tile, in this order. */
const MARKS: { method: Run['method']; label: string; title: string }[] = [
  { method: 'F', label: 'walk', title: 'Ferrata: the agent walks the cursor' },
  { method: 'T1', label: 't2c', title: 'One-shot text2cypher' },
  { method: 'T2', label: 'mcp', title: 'Agentic text2cypher: get_schema + read_cypher' },
];

const pct = (x: number | null | undefined) => (x == null ? '–' : `${Math.round(x * 100)}%`);

/** The run of a method for the tile marks: small tier first (it covers every method). */
function runFor(runs: Run[], method: Run['method'], tier: string): Run | undefined {
  return runs.find((r) => r.method === method && r.tier === tier);
}

export function Scoreboard({ data, error, onOpenWalk }: { data: ResultsIndex | null; error: string | null; onOpenWalk?: (qid: string) => void }) {
  const [hops, setHops] = useState<number | 'all'>('all');
  const [set, setSet] = useState<'all' | 'headline'>('all');
  const tiers = useMemo(() => [...new Set((data?.runs ?? []).map((r) => r.tier))], [data]);
  const [tier, setTier] = useState<string>('small');
  const [open, setOpen] = useState<string | null>(null);

  if (error)
    return (
      <div className="scoreboard" data-testid="scoreboard">
        <p className="muted">Scoreboard data is not in this build ({error}).</p>
      </div>
    );
  if (!data)
    return (
      <div className="scoreboard" data-testid="scoreboard">
        <p className="muted">Loading the scoreboard…</p>
      </div>
    );

  const t = tiers.includes(tier) ? tier : (tiers[0] ?? 'small');
  const qs = data.questions.filter((q) => (hops === 'all' || q.hops === hops) && (set === 'all' || q.headline));
  const pending = data.runs.length === 0;
  const counts = [0, 1, 2, 3].map((h) => data.questions.filter((q) => q.hops === h).length);
  const openQ = open ? data.questions.find((q) => q.id === open) : null;

  return (
    <div className="scoreboard" data-testid="scoreboard">
      <div className="sb-head">
        <div>
          <h2 className="panel-title">Eval · Neo4j text2cypher, offshoreleaks test split</h2>
          <p className="muted small">
            {n0(data.questions.length)} questions taken verbatim
            {data.sets ? ` · headline set ${n0(data.sets.headline)} (gold runs on Neo4j and our store returns the same rows)` : ''}
            {pending ? ' · results pending' : data.summaryAt ? ` · summary ${data.summaryAt.slice(0, 16).replace('T', ' ')} UTC` : ''}
          </p>
        </div>
        <div className="sb-filters">
          <div className="segmented" role="group" aria-label="Hops in the gold query">
            <button type="button" className={hops === 'all' ? 'seg on' : 'seg'} onClick={() => setHops('all')}>
              all
            </button>
            {[0, 1, 2, 3].map((h) => (
              <button
                key={h}
                type="button"
                className={hops === h ? 'seg on' : 'seg'}
                onClick={() => setHops(h)}
                title="Relationship patterns in the gold query (parsed, approximate)"
              >
                {h === 3 ? '3+' : h} hop{h === 1 ? '' : 's'} <span className="chip-n">{counts[h]}</span>
              </button>
            ))}
          </div>
          <div className="segmented" role="group" aria-label="Question set">
            <button type="button" className={set === 'all' ? 'seg on' : 'seg'} onClick={() => setSet('all')}>
              all 115
            </button>
            <button type="button" className={set === 'headline' ? 'seg on' : 'seg'} onClick={() => setSet('headline')}>
              headline
            </button>
          </div>
          {tiers.length > 1 && (
            <div className="segmented" role="group" aria-label="Tier">
              {tiers.map((x) => (
                <button key={x} type="button" className={t === x ? 'seg on' : 'seg'} onClick={() => setTier(x)}>
                  {x} tier
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="sb-totals">
        {MARKS.map((m) => {
          const run = runFor(data.runs, m.method, t);
          const metrics = set === 'headline' ? run?.headline : run?.goldOk;
          const shown = run ? qs.filter((q) => run.byQ[q.id]) : [];
          const correct = run ? shown.filter((q) => run.byQ[q.id]!.c === true).length : 0;
          const impossible = run ? shown.filter((q) => run.byQ[q.id]!.v > 0).length : 0;
          return (
            <div key={m.method} className="sb-total" data-testid={`total-${m.method}`}>
              <span className="sb-total-label">
                <span className={`mark-dot m-${m.method}`} aria-hidden="true" /> {m.title}
              </span>
              {run ? (
                <>
                  <span className="num sb-total-n">
                    {n0(correct)} / {n0(shown.length)}
                  </span>
                  <span className="muted small">
                    correct in this view
                    {metrics ? ` · accuracy ${pct(metrics.accuracy)} on ${set === 'headline' ? 'the headline set' : 'gold-ok questions'}` : ''}
                    {m.method !== 'F' ? ` · schema-impossible ${n0(impossible)}` : ''}
                    {run.models.length ? ` · ${run.models.join(', ')}` : ''}
                  </span>
                </>
              ) : (
                <span className="pending-label">pending</span>
              )}
            </div>
          );
        })}
      </div>

      <div className="tiles">
        {qs.map((q) => (
          <button
            key={q.id}
            type="button"
            className={open === q.id ? 'tile on' : 'tile'}
            data-testid="tile"
            data-qid={q.id}
            title={q.q}
            onClick={() => setOpen(open === q.id ? null : q.id)}
          >
            <span className="tile-id mono">{q.id.replace('instance_id_', '#')}</span>
            <span className="tile-marks">
              {MARKS.map((m) => {
                const v = runFor(data.runs, m.method, t)?.byQ[q.id];
                const cls = !v ? 'pend' : v.c === true ? 'ok' : v.c === null ? 'unv' : 'bad';
                const verdict = !v ? 'pending' : v.c === true ? 'correct' : v.c === null ? 'unverifiable' : (v.r ?? 'wrong');
                return (
                  <span key={m.method} className={`tile-mark ${cls}`} title={`${m.title}: ${verdict}`}>
                    <span className="sr-only">
                      {m.label}: {verdict};
                    </span>
                  </span>
                );
              })}
            </span>
            <span className="tile-foot">{pending ? 'pending' : `${q.hops === 3 ? '3+' : q.hops} hop${q.hops === 1 ? '' : 's'}`}</span>
          </button>
        ))}
      </div>

      {openQ && (
        <div className="tile-detail" data-testid="tile-detail">
          <p className="tile-q">{openQ.q}</p>
          <p className="muted small">
            <span className="mono">{openQ.id}</span> · gold {openQ.gold ?? 'unknown'} ·{' '}
            {openQ.headline ? 'in the headline set' : 'outside the headline set'}
          </p>
          <ul className="tile-verdicts">
            {MARKS.map((m) => {
              const v = runFor(data.runs, m.method, t)?.byQ[openQ.id];
              return (
                <li key={m.method}>
                  <span className={`mark-dot m-${m.method}`} aria-hidden="true" /> {m.title}:{' '}
                  {!v ? 'pending' : v.c === true ? 'correct' : v.c === null ? 'unverifiable' : `wrong (${v.e ?? v.r ?? 'mismatch'})`}
                  {v && v.v > 0 ? ` · ${v.v} schema violation${v.v === 1 ? '' : 's'}` : ''}
                </li>
              );
            })}
          </ul>
          {onOpenWalk && runFor(data.runs, 'F', t)?.byQ[openQ.id] && (
            <button type="button" className="btn" onClick={() => onOpenWalk(openQ.id)}>
              Replay the agent's walk
            </button>
          )}
        </div>
      )}
    </div>
  );
}
