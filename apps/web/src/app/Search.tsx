// The left pane of a walk: name search (every namesake, with its degree, for the walker to choose), whole-label
// starts, the goal that ranks sample nodes, and the walk ledger: every step taken, refused ones included.
import { useState, type FormEvent } from 'react';
import type { Catalog, FindHit, FindResult } from '@ferrata/core';
import type { LogItem } from '../walk';
import { clip, ms, n0 } from '../format';

interface Props {
  catalog: Catalog | null;
  ready: boolean;
  busy: boolean;
  hits: FindResult | null;
  query: string;
  log: LogItem[];
  goal: string;
  onGoal: (g: string) => void;
  onSearch: (text: string, label?: string) => void;
  onPick: (hit: FindHit) => void;
  onStart: (label: string) => void;
  /** The search itself failed (not: nothing matched). */
  error?: string | null;
}

/** Where a node is: a country, or a jurisdiction. */
function place(h: FindHit): string | null {
  const p = h.props;
  const v = p.countries ?? p.jurisdiction_description ?? p.country_codes ?? p.jurisdiction;
  return v === undefined ? null : String(v);
}

export function Search({ catalog, ready, busy, hits, query, log, goal, onGoal, onSearch, onPick, onStart, error }: Props) {
  const [text, setText] = useState(query);
  const [label, setLabel] = useState('');
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (text.trim()) onSearch(text, label || undefined);
  };
  const list = hits?.ok ? hits.hits : [];
  const exactName = query.trim();
  const namesakes = list.filter((h) => h.name.trim() === exactName);
  return (
    <div className="pane-inner">
      <form className="search" onSubmit={submit} role="search">
        <label className="pane-label" htmlFor="search">
          Find a name
        </label>
        <div className="search-row">
          <input
            id="search"
            data-testid="search-input"
            placeholder={ready ? 'e.g. MOSSACK FONSECA & CO.' : 'the engine is loading…'}
            value={text}
            onChange={(e) => setText(e.target.value)}
            disabled={!ready}
            autoComplete="off"
            spellCheck={false}
          />
          <select aria-label="Label" value={label} onChange={(e) => setLabel(e.target.value)} disabled={!ready}>
            <option value="">any label</option>
            {catalog?.labels.map((l) => (
              <option key={l.name} value={l.name}>
                {l.name}
              </option>
            ))}
          </select>
        </div>
        <button type="submit" className="btn" disabled={!ready || busy || !text.trim()}>
          Search
        </button>
      </form>

      {error && (
        <p className="error small" role="alert" data-testid="search-error">
          The search did not run: {error}
        </p>
      )}
      {hits && !hits.ok && <p className="error small">{hits.refusal.message}</p>}
      {hits?.ok && (
        <div className="hits" data-testid="hits">
          {namesakes.length > 1 && (
            <p className="namesake-note">
              <strong>{n0(hits.namesakeTotal ?? namesakes.length)} nodes</strong> share this exact name. A query with{' '}
              <span className="mono">LIMIT 1</span> would pick one for you; here you pick.
            </p>
          )}
          {hits.note && <p className="muted small">{hits.note}</p>}
          {list.length === 0 && <p className="muted small">No node has these words in its name.</p>}
          {list.map((h) => {
            const namesake = namesakes.length > 1 && h.name.trim() === exactName;
            const where = place(h);
            return (
              <button
                key={h.nodeId}
                type="button"
                className={namesake ? 'hit namesake' : 'hit'}
                data-testid="hit"
                data-namesake={namesake ? 'true' : 'false'}
                data-node-id={h.nodeId}
                disabled={busy}
                onClick={() => onPick(h)}
              >
                <span className="hit-top">
                  <span className="label-chip small">{h.label}</span>
                  <span className="hit-name">{h.name || `node ${h.nodeId}`}</span>
                </span>
                <span className="hit-meta">
                  {where ? <span>{clip(where, 30)}</span> : <span className="muted">no country</span>}
                  <span className="mono muted">{h.nodeId}</span>
                  <span className="hit-deg">
                    <span className="num" data-testid="hit-degree">
                      {n0(h.degree)}
                    </span>{' '}
                    edges
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      )}

      {catalog && (
        <div className="starts">
          <span className="pane-label">Or start from a whole label</span>
          <div className="start-row">
            {catalog?.labels.map((l) => (
              <button
                key={l.name}
                type="button"
                className="chip"
                data-testid="start"
                data-label={l.name}
                disabled={!ready || busy}
                onClick={() => onStart(l.name)}
              >
                {l.name} <span className="chip-n">{n0(l.count)}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      <label className="goal">
        <span className="pane-label">Goal (optional)</span>
        <input value={goal} onChange={(e) => onGoal(e.target.value)} placeholder="ranks sample nodes by its words" disabled={!ready} />
      </label>

      <section className="ledger" aria-label="Walk ledger">
        <span className="pane-label">This walk</span>
        {log.length === 0 ? (
          <p className="muted small">Every step lands here, refused ones too.</p>
        ) : (
          <ol className="ledger-list" data-testid="walk-ledger">
            {log.map((l) => (
              <li key={l.i} className={l.ok ? 'ledger-item' : 'ledger-item refused'} title={l.refusal?.message}>
                <span className="ledger-i num">{l.i + 1}</span>
                <span className="ledger-text mono">{l.text}</span>
                <span className="ledger-n num">{l.ok ? (l.size === null ? '' : `${n0(l.size)}${l.capped ? '+' : ''}`) : 'refused'}</span>
                <span className="ledger-ms">{ms(l.ms)}</span>
              </li>
            ))}
          </ol>
        )}
      </section>
    </div>
  );
}
