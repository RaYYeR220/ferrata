// Connect: two names, the shortest real paths between them (bounded, undirected, over the data relationship
// types), each node expandable to its menu, and "walk this path", which turns a path into a cursor walk with a
// compiled query. An honest empty state when nothing connects within the bound.
import { useState, type FormEvent } from 'react';
import { tripleExists, type FindHit, type Menu } from '@ferrata/core';
import { WalkSession, type WalkContext } from '../walk';
import { clip, n0 } from '../format';

export interface ConnectState {
  from: FindHit | null;
  to: FindHit | null;
  paths: { nodes: FindHit[]; rels: string[] }[] | null;
  truncated: boolean;
  error: string | null;
  /** Expanded nodes: their menu, 'loading', or why it could not be read. */
  open: Record<number, Menu | 'loading' | { error: string }>;
}

export const newConnectState = (): ConnectState => ({ from: null, to: null, paths: null, truncated: false, error: null, open: {} });

const MAX_HOPS = 6;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

function Picker({
  ctx,
  title,
  value,
  onPick,
  testid,
}: {
  ctx: WalkContext | null;
  title: string;
  value: FindHit | null;
  onPick: (h: FindHit | null) => void;
  testid: string;
}) {
  const [text, setText] = useState('');
  const [hits, setHits] = useState<FindHit[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const search = async (e: FormEvent) => {
    e.preventDefault();
    if (!ctx || !text.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const r = await new WalkSession(ctx).find(text, undefined, 8);
      if (r.ok) setHits(r.hits);
      else {
        setHits(null);
        setError(r.refusal.message);
      }
    } catch (err) {
      setHits(null);
      setError(`the search did not run: ${message(err)}`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="picker">
      <span className="pane-label">{title}</span>
      {value ? (
        <div className="picked">
          <span className="label-chip small">{value.label}</span>
          <span className="hit-name">{value.name}</span>
          <span className="num muted">{n0(value.degree)}</span>
          <button type="button" className="link" onClick={() => onPick(null)}>
            change
          </button>
        </div>
      ) : (
        <>
          <form className="search-row" onSubmit={search}>
            <input
              data-testid={`${testid}-input`}
              aria-label={`${title}: a name`}
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="a name"
              disabled={!ctx}
            />
            <button type="submit" className="btn" disabled={!ctx || busy}>
              {busy ? '…' : 'Find'}
            </button>
          </form>
          {hits?.map((h) => (
            <button key={h.nodeId} type="button" className="hit" data-testid={`${testid}-hit`} onClick={() => onPick(h)}>
              <span className="hit-top">
                <span className="label-chip small">{h.label}</span>
                <span className="hit-name">{h.name}</span>
              </span>
              <span className="hit-meta">
                <span>{String(h.props.countries ?? h.props.jurisdiction_description ?? '')}</span>
                <span className="num">{n0(h.degree)} edges</span>
              </span>
            </button>
          ))}
          {error && (
            <p className="error small" role="alert">
              {error}
            </p>
          )}
          {hits?.length === 0 && <p className="muted small">No node has these words in its name.</p>}
        </>
      )}
    </div>
  );
}

export function Connect({
  ctx,
  state,
  onChange,
  onWalk,
}: {
  ctx: WalkContext | null;
  state: ConnectState;
  onChange: () => void;
  /** Hands a walk built from a path to the Walk tab. */
  onWalk: (s: WalkSession) => void;
}) {
  const [busy, setBusy] = useState(false);
  const run = async () => {
    if (!ctx || !state.from || !state.to) return;
    setBusy(true);
    state.error = null;
    try {
      const r = await new WalkSession(ctx).cursor.connect(state.from.nodeId, state.to.nodeId, { maxHops: MAX_HOPS, k: 3 });
      if (r.ok) {
        state.paths = r.paths;
        state.truncated = !!r.truncated;
      } else {
        state.paths = null;
        state.error = r.refusal.message;
      }
      state.open = {};
    } catch (e) {
      state.error = e instanceof Error ? e.message : String(e);
    } finally {
      setBusy(false);
      onChange();
    }
  };

  const expand = async (nodeId: number) => {
    if (!ctx) return;
    if (state.open[nodeId]) {
      delete state.open[nodeId];
      onChange();
      return;
    }
    state.open[nodeId] = 'loading';
    onChange();
    try {
      const r = await new WalkSession(ctx).step('focus', { nodeId });
      state.open[nodeId] = r.ok && 'menu' in r ? r.menu : { error: r.ok ? 'no menu here' : r.refusal.message };
    } catch (e) {
      state.open[nodeId] = { error: message(e) };
    }
    onChange();
  };

  /** focus(first) then, per edge, hop and pin the next node: a walk whose compiled query is the path. */
  const walkPath = async (path: { nodes: FindHit[]; rels: string[] }) => {
    if (!ctx) return;
    setBusy(true);
    state.error = null;
    try {
      const s = new WalkSession(ctx, `${path.nodes[0]!.name} ↔ ${path.nodes.at(-1)!.name}`);
      let r = await s.step('focus', { nodeId: path.nodes[0]!.nodeId });
      for (let i = 0; r.ok && i < path.rels.length; i++) {
        const next = path.nodes[i + 1]!;
        // connect() reports types only; the catalog says which way the type runs between these two labels.
        const from = path.nodes[i]!.label;
        const dir = tripleExists(ctx.catalog, path.rels[i]!, 'out', from, next.label) ? 'out' : 'in';
        r = await s.step('hop', { type: path.rels[i], dir, label: next.label });
        if (r.ok) r = await s.step('focus', { nodeId: next.nodeId });
      }
      onWalk(s);
    } catch (e) {
      state.error = `the path could not be walked: ${message(e)}`;
    } finally {
      setBusy(false);
      onChange();
    }
  };

  return (
    <>
      <aside className="left pane">
        <div className="pane-inner">
          <Picker
            ctx={ctx}
            title="From"
            value={state.from}
            testid="connect-from"
            onPick={(h) => ((state.from = h), (state.paths = null), onChange())}
          />
          <Picker ctx={ctx} title="To" value={state.to} testid="connect-to" onPick={(h) => ((state.to = h), (state.paths = null), onChange())} />
          <button type="button" className="btn primary" data-testid="connect-run" disabled={!ctx || busy || !state.from || !state.to} onClick={run}>
            {busy ? 'Looking…' : `Shortest paths, up to ${MAX_HOPS} hops`}
          </button>
        </div>
      </aside>
      <section className="centre pane">
        {!state.paths && !state.error && (
          <div className="stage-empty">
            <p>
              Pick two names. The store answers with the shortest real paths between them, every hop a real edge, or says that none exists within{' '}
              {MAX_HOPS} hops.
            </p>
          </div>
        )}
        {state.error && <p className="error">{state.error}</p>}
        {state.paths && (
          <div className="stage">
            {state.paths.length === 0 ? (
              <p className="empty-honest" data-testid="no-path">
                No path within {MAX_HOPS} hops between these two nodes.
              </p>
            ) : (
              state.paths.map((p, pi) => (
                <div key={pi} className="path" data-testid="path">
                  <div className="path-head">
                    <span className="pane-label">
                      Path {pi + 1} · {p.rels.length} {p.rels.length === 1 ? 'hop' : 'hops'}
                    </span>
                    <button type="button" className="btn" disabled={busy} onClick={() => walkPath(p)}>
                      Walk this path
                    </button>
                  </div>
                  <div className="chain">
                    {p.nodes.map((n, i) => (
                      <span key={i} className="chain-seg">
                        {i > 0 && <span className="chain-rel mono">— {p.rels[i - 1]} —</span>}
                        <button type="button" className="chain-node" onClick={() => expand(n.nodeId)} title="Show its menu">
                          <span className="label-chip small">{n.label}</span>
                          <span title={n.name}>{clip(n.name, 64)}</span>
                          <span className="num muted">{n0(n.degree)}</span>
                        </button>
                      </span>
                    ))}
                  </div>
                  {p.nodes.map((n) => {
                    const m = state.open[n.nodeId];
                    if (!m) return null;
                    return (
                      <div key={n.nodeId} className="chain-menu">
                        <span className="pane-label">{clip(n.name, 40)} · ways on</span>
                        {m === 'loading' ? (
                          <p className="muted small">reading its menu…</p>
                        ) : 'error' in m ? (
                          <p className="error small">Its menu could not be read: {m.error}</p>
                        ) : (
                          m.hops.map((h) => (
                            <span key={`${h.type}${h.dir}${h.label}`} className="chip quiet">
                              <span className="mono">
                                {h.dir === 'out' ? '→' : '←'} {h.type}
                              </span>{' '}
                              {h.label} <span className="chip-n">{n0(h.edges)}</span>
                            </span>
                          ))
                        )}
                      </div>
                    );
                  })}
                </div>
              ))
            )}
            {state.truncated && <p className="muted small">More paths of the same length exist; the first distinct ones are shown.</p>}
          </div>
        )}
      </section>
    </>
  );
}
