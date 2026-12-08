// The compiled query: one deterministic statement generated from the walk, its params kept apart, the action
// that runs it on the engine, the answer, and PROFILE totals from Relate.
import type { ReactNode } from 'react';
import type { AnswerResult } from '@ferrata/core';
import type { Shape } from '../walk';
import { cell, hash, ms, n0, showValue } from '../format';

const KEYWORDS =
  /\b(MATCH|WHERE|RETURN|AND|OR|NOT|ORDER BY|LIMIT|DISTINCT|DESC|AS|IN|IS NULL|IS NOT NULL|CONTAINS|STARTS WITH|count|collect|min|max|sum|avg)\b|(\$p\d+)/g;

/** Keywords and params marked up; the element's text stays exactly the statement. */
function Highlighted({ text }: { text: string }) {
  const parts: ReactNode[] = [];
  let at = 0;
  for (const m of text.matchAll(KEYWORDS)) {
    if (m.index! > at) parts.push(text.slice(at, m.index));
    parts.push(
      <span key={m.index} className={m[2] ? 'cy-param' : 'cy-kw'}>
        {m[0]}
      </span>,
    );
    at = m.index! + m[0].length;
  }
  if (at < text.length) parts.push(text.slice(at));
  return <>{parts}</>;
}

const SHAPES: { id: Shape; label: string; title: string }[] = [
  { id: 'count', label: 'Count', title: 'How many rows the walk matches' },
  { id: 'rows', label: 'Rows', title: 'The first 50 nodes where the walk stands' },
  { id: 'group', label: 'Group by', title: 'Each node where the walk stands, with how many of the previous step it reaches' },
];

interface Props {
  cypher: string | null;
  params: Record<string, unknown> | null;
  placeholder: string;
  shape?: Shape;
  canGroup?: boolean;
  onShape?: (s: Shape) => void;
  runLabel?: string;
  onRun?: () => void;
  running?: boolean;
  answer?: AnswerResult | null;
  answerShape?: Shape;
  error?: string | null;
  note?: ReactNode;
  footer?: ReactNode;
}

export function CypherPanel(p: Props) {
  const params = p.params ? Object.entries(p.params) : [];
  const a = p.answer;
  const single = a && a.rows.length === 1 && a.columns.length === 1 ? a.rows[0]![a.columns[0]!] : undefined;
  return (
    <div className="cypher-panel">
      <div className="panel-head">
        <h2 className="panel-title">Compiled query</h2>
        {p.cypher && (
          <span className="hash mono" title="Same walk, same query: a hash of the statement and its params">
            #{hash(p.cypher + JSON.stringify(p.params ?? {}))}
          </span>
        )}
      </div>
      {p.cypher ? (
        <pre className="cypher" data-testid="cypher">
          <Highlighted text={p.cypher} />
        </pre>
      ) : (
        <p className="cypher-empty" data-testid="cypher-empty">
          {p.placeholder}
        </p>
      )}
      {params.length > 0 && (
        <dl className="params">
          {params.map(([k, v]) => (
            <div key={k} className="param" data-testid="param" data-name={k}>
              <dt className="mono cy-param">${k}</dt>
              <dd className="mono">{showValue(v)}</dd>
            </div>
          ))}
        </dl>
      )}
      {p.note}
      {p.onRun && (
        <div className="run-row">
          {p.onShape && (
            <div className="segmented" role="group" aria-label="Answer shape">
              {SHAPES.filter((s) => s.id !== 'group' || p.canGroup).map((s) => (
                <button
                  key={s.id}
                  type="button"
                  data-testid={`shape-${s.id}`}
                  className={p.shape === s.id ? 'seg on' : 'seg'}
                  title={s.title}
                  aria-pressed={p.shape === s.id}
                  onClick={() => p.onShape?.(s.id)}
                >
                  {s.label}
                </button>
              ))}
            </div>
          )}
          <button type="button" className="btn primary" data-testid="run" disabled={!p.cypher || p.running} onClick={p.onRun}>
            {p.running ? 'Running…' : (p.runLabel ?? 'Run')}
          </button>
        </div>
      )}
      {p.error && <p className="error">{p.error}</p>}
      {a && (
        <div className="answer" data-testid="answer">
          {single !== undefined && p.answerShape === 'count' ? (
            <div className="answer-big">
              <span className="num answer-n" data-testid="answer-count">
                {typeof single === 'number' ? n0(single) : String(single)}
              </span>
              <span className="muted">{a.columns[0]}</span>
            </div>
          ) : (
            <div className="table-wrap">
              <table className="rows">
                <thead>
                  <tr>
                    {a.columns.map((c) => (
                      <th key={c} className="mono">
                        {c}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {a.rows.slice(0, 50).map((r, i) => (
                    <tr key={i}>
                      {a.columns.map((c) => (
                        <td key={c}>{cell(r[c])}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="muted small">
                {a.rows.length > 50 ? `first 50 of ${n0(a.rows.length)} rows` : `${n0(a.rows.length)} ${a.rows.length === 1 ? 'row' : 'rows'}`}
              </p>
            </div>
          )}
          {a.profile && (
            <p className="profile mono" data-testid="profile">
              PROFILE · {n0(a.profile.dbHits)} db hits · {ms(a.profile.ms)}
            </p>
          )}
        </div>
      )}
      {p.footer}
    </div>
  );
}
