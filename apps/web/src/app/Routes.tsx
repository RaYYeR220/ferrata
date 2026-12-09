// Routes: walks that answered, stored by their shape (labels, types, directions, filter keys; values stripped).
// Read from the store's ledger and shown by signature. "Walk this route" replays its steps; "from the current
// node" applies its hops and filters to where the walk stands now.
import { useEffect, useState } from 'react';
import type { Engine } from '@ferrata/core';
import { describeStep } from '../walk';
import { n0 } from '../format';

export interface RouteRow {
  id: string;
  signature: string;
  template: string;
  goal: string;
  uses: number;
  wins: number;
  steps: { op: string; args: unknown }[];
}

const num = (v: unknown) => (typeof v === 'bigint' ? Number(v) : Number(v ?? 0));

/** Routes in this store's ledger; none in a store without one. A failed read throws. */
async function readRoutes(engine: Engine): Promise<RouteRow[]> {
  const r = await engine.query(
    `MATCH (r:Route)
RETURN r.id AS id, r.signature AS signature, r.template AS template, r.goal AS goal, r.uses AS uses, r.wins AS wins, r.steps AS steps
ORDER BY wins DESC, uses DESC
LIMIT 200`,
  );
  return r.rows.map((x) => {
    let steps: RouteRow['steps'] = [];
    try {
      const v = JSON.parse(String(x.steps ?? '[]'));
      if (Array.isArray(v)) steps = v;
    } catch {
      /* a route without readable steps still shows */
    }
    return {
      id: String(x.id),
      signature: String(x.signature),
      template: String(x.template ?? ''),
      goal: String(x.goal ?? ''),
      uses: num(x.uses),
      wins: num(x.wins),
      steps,
    };
  });
}

/** Steps after the route's own start (find/start/focus): the part that carries over to another node. */
export const portable = (r: RouteRow) => {
  const i = r.steps.findIndex((s) => s.op === 'hop' || s.op === 'filter' || s.op === 'filterRel');
  return i < 0 ? [] : r.steps.slice(i).filter((s) => s.op !== 'answer' && s.op !== 'look');
};

export function Routes({
  engine,
  canApply,
  onWalk,
  onApply,
}: {
  engine: Engine | null;
  /** A walk stands somewhere, so a route's hops and filters can run from there. */
  canApply: boolean;
  onWalk: (r: RouteRow) => void;
  onApply: (r: RouteRow) => void;
}) {
  const [routes, setRoutes] = useState<RouteRow[] | null>(null);
  const [sel, setSel] = useState<RouteRow | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!engine) return;
    readRoutes(engine).then(setRoutes, (e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, [engine]);
  return (
    <>
      <aside className="left pane">
        <div className="pane-inner">
          <span className="pane-label">Routes in this store</span>
          {!engine && <p className="muted small">Routes are read from the store once the engine is up.</p>}
          {engine && routes === null && !error && <p className="muted small">Reading routes…</p>}
          {error && (
            <p className="error small" role="alert" data-testid="routes-error">
              Routes could not be read: {error}
            </p>
          )}
          {routes?.length === 0 && (
            <p className="muted small">
              No routes yet. A walk that answers becomes a route when it is recorded (`ferrata ui --record`, or the eval's train pass).
            </p>
          )}
          {!!routes?.length && (
            <p className="muted small" data-testid="routes-note">
              Uses and confirmations are counted across all eval runs recorded in the source store, not only the walks you can replay here.
            </p>
          )}
          <div className="replay-list" data-testid="routes">
            {routes?.map((r) => (
              <button
                key={r.id}
                type="button"
                className={sel?.id === r.id ? 'replay-item on' : 'replay-item'}
                data-testid="route"
                onClick={() => setSel(r)}
              >
                <span className="replay-goal mono small">{r.signature}</span>
                <span className="replay-meta">
                  <span title="Counted over every walk recorded in the source store, the eval's runs included">used {n0(r.uses)}×</span>
                  <span>{n0(r.wins)} confirmed</span>
                </span>
              </button>
            ))}
          </div>
        </div>
      </aside>
      <section className="centre pane">
        {!sel ? (
          <div className="stage-empty">
            <p>A route is a walk's shape with its values stripped. Pick one to see its steps and walk it again.</p>
          </div>
        ) : (
          <div className="stage">
            <h2 className="replay-title">{sel.goal}</h2>
            <p className="replay-sub">
              <span className="mono">{sel.id}</span>
              <span>used {n0(sel.uses)}×</span>
              <span>{n0(sel.wins)} confirmed correct</span>
            </p>
            <pre className="cypher small">{sel.signature}</pre>
            <ol className="replay-steps">
              {sel.steps.map((s, i) => (
                <li key={i} className="rs">
                  <span className="rs-btn">
                    <span className="num rs-i">{i + 1}</span>
                    <span className="mono rs-text">{describeStep(s.op, s.args)}</span>
                  </span>
                </li>
              ))}
            </ol>
            <div className="run-row">
              <button type="button" className="btn primary" onClick={() => onWalk(sel)}>
                Walk this route
              </button>
              <button type="button" className="btn" disabled={!canApply || portable(sel).length === 0} onClick={() => onApply(sel)}>
                Apply from the current node
              </button>
            </div>
          </div>
        )}
      </section>
    </>
  );
}
