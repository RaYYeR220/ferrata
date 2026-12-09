// Replays: recorded walks (the store's own ledger, and the eval's agent walks), run again step by step through a
// fresh cursor. At each step: what was recorded, what the store says now, the menu the walker stood at, and the
// compiled query (right pane). Eval walks show the baselines' queries beside them, hallucinations underlined.
import { useEffect, useState, type ReactNode } from 'react';
import type { Catalog } from '@ferrata/core';
import { ledgerSteps, ledgerWalks, ReplaySession, type ReplayItem, type Snapshot } from '../replay';
import { describeStep, type WalkContext } from '../walk';
import { MenuPanel } from './MenuPanel';
import { GraphCanvas } from './GraphCanvas';
import { clip, n0 } from '../format';

/** Replay state that outlives the tab (switching tabs unmounts it). */
export interface ReplayState {
  ledger: ReplayItem[] | null;
  selected: ReplayItem | null;
  session: ReplaySession | null;
  snap: Snapshot | null;
  error: string | null;
  /** The ledger could not be read (not the same as an empty ledger). */
  ledgerError: string | null;
}

export const newReplayState = (): ReplayState => ({ ledger: null, selected: null, session: null, snap: null, error: null, ledgerError: null });

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

interface Props {
  ctx: WalkContext | null;
  catalog: Catalog | null;
  evalWalks: ReplayItem[] | null;
  state: ReplayState;
  /** Where an eval run's walk comes from and how it scored: the run's label, and the eval's verdict (not `confirmed`). */
  evalInfo: (it: ReplayItem) => { label: string | null; correct: boolean | null } | null;
  /** Called whenever the state changes (the right pane shows the snapshot's query). */
  onChange: () => void;
}

function Item({ it, active, onPick, info }: { it: ReplayItem; active: boolean; onPick: () => void; info: Props['evalInfo'] }) {
  const e = info(it);
  return (
    <button type="button" className={active ? 'replay-item on' : 'replay-item'} data-testid="replay-item" data-id={it.id} onClick={onPick}>
      <span className="replay-goal">{clip(it.goal || '(no goal)', 110)}</span>
      <span className="replay-meta">
        <span className="tag">{it.method === 'human' ? 'person' : it.method}</span>
        {it.model && <span className="mono">{it.model}</span>}
        <span>{n0(it.steps)} steps</span>
        {it.outcome && <span>{it.outcome.replace(/_/g, ' ')}</span>}
        {e?.label && <span className="tag" data-testid="replay-run">{e.label}</span>}
        {e?.correct === true && <span className="mark ok" data-testid="eval-mark">eval: correct</span>}
        {e?.correct === false && <span className="mark bad" data-testid="eval-mark">eval: wrong</span>}
        {it.source === 'ledger' && it.correct === true && <span className="mark ok">confirmed</span>}
      </span>
    </button>
  );
}

/** The baseline's query with every token the grounding check flagged underlined. */
function Flagged({ cypher, tokens }: { cypher: string; tokens: string[] }) {
  if (!tokens.length) return <>{cypher}</>;
  const esc = tokens.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const parts: ReactNode[] = [];
  let at = 0;
  for (const m of cypher.matchAll(new RegExp(esc, 'g'))) {
    if (m.index! > at) parts.push(cypher.slice(at, m.index));
    parts.push(
      <mark key={m.index} className="flag">
        {m[0]}
      </mark>,
    );
    at = m.index! + m[0].length;
  }
  parts.push(cypher.slice(at));
  return <>{parts}</>;
}

export function Replays({ ctx, catalog, evalWalks, evalInfo, state, onChange }: Props) {
  const [busy, setBusy] = useState(false);
  const engine = ctx?.engine ?? null;

  const readLedger = async () => {
    if (!engine) return;
    state.ledgerError = null;
    try {
      state.ledger = await ledgerWalks(engine);
    } catch (e) {
      state.ledger = null;
      state.ledgerError = message(e);
    }
    onChange();
  };

  useEffect(() => {
    if (engine && !state.ledger && !state.ledgerError) readLedger();
  }, [engine]);

  const pick = async (it: ReplayItem) => {
    if (busy) return;
    if (!ctx) {
      // The engine is still loading: show the walk now; the effect below runs it once the engine is up.
      state.selected = it;
      state.session = null;
      state.snap = null;
      state.error = null;
      onChange();
      return;
    }
    setBusy(true);
    try {
      state.selected = it;
      state.error = null;
      const steps = it.recorded ?? (await ledgerSteps(ctx.engine, it.id));
      state.session = new ReplaySession(ctx, it, steps);
      state.snap = await state.session.to(0);
    } catch (e) {
      state.error = message(e);
    } finally {
      setBusy(false);
      onChange();
    }
  };

  // Opened from a scoreboard tile: load it as soon as the engine can replay it.
  useEffect(() => {
    if (ctx && state.selected && !state.session && !busy) pick(state.selected);
  }, [ctx, state.selected]);

  const go = async (k: number) => {
    const s = state.session;
    if (!s) return;
    setBusy(true);
    try {
      state.snap = await s.to(k);
    } catch (e) {
      state.error = message(e);
    } finally {
      setBusy(false);
      onChange();
    }
  };

  const s = state.session;
  const snap = state.snap;
  const k = snap?.k ?? 0;
  const sel = state.selected;

  return (
    <>
      <aside className="left pane">
        <div className="pane-inner">
          <div className="pane-head">
            <span className="pane-label">In this store's ledger</span>
            <button type="button" className="link" onClick={readLedger} disabled={!engine}>
              refresh
            </button>
          </div>
          <div className="replay-list" data-testid="ledger-walks">
            {!engine && <p className="muted small">Ledger walks are read from the store once the engine is up.</p>}
            {engine && state.ledger === null && !state.ledgerError && <p className="muted small">Reading the ledger…</p>}
            {state.ledgerError && (
              <p className="error small" role="alert" data-testid="ledger-error">
                The ledger could not be read: {state.ledgerError}
              </p>
            )}
            {state.ledger?.length === 0 && (
              <p className="muted small">No walks recorded in this store yet. `ferrata ui --record` saves the walks you take here.</p>
            )}
            {state.ledger?.map((it) => (
              <Item key={it.id} it={it} active={sel?.id === it.id} onPick={() => pick(it)} info={evalInfo} />
            ))}
          </div>
          <span className="pane-label">From the eval run</span>
          <div className="replay-list" data-testid="eval-walks">
            {evalWalks === null && <p className="muted small">Loading…</p>}
            {evalWalks?.length === 0 && <p className="muted small">Eval walks are pending: none in this build yet.</p>}
            {evalWalks?.map((it) => (
              <Item key={it.id} it={it} active={sel?.id === it.id} onPick={() => pick(it)} info={evalInfo} />
            ))}
          </div>
        </div>
      </aside>
      <section className="centre pane">
        {!sel && (
          <div className="stage-empty">
            <p>Pick a walk. Each step runs again here, against this store, and the right pane shows the query it compiles to.</p>
          </div>
        )}
        {sel && (
          <div className="stage">
            <div className="replay-head">
              <h2 className="replay-title">{sel.goal || '(no goal)'}</h2>
              <p className="replay-sub">
                <span className="tag">{sel.method === 'human' ? 'walked by a person' : `${sel.method} · agent`}</span>
                {sel.model && <span className="mono">{sel.model}</span>}
                {sel.questionId && <span className="mono">{sel.questionId}</span>}
                {sel.tokens && (
                  <span>
                    {n0(sel.tokens.in)} tokens in · {n0(sel.tokens.out)} out
                  </span>
                )}
              </p>
            </div>
            {!ctx && (
              <p className="replay-now" data-testid="replay-waiting">
                The engine is still loading; the replay starts when it is up.
              </p>
            )}
            {s && (
              <div className="scrubber">
                <button
                  type="button"
                  className="btn"
                  data-testid="replay-start"
                  aria-label="First step"
                  disabled={busy || k === 0}
                  onClick={() => go(0)}
                >
                  ⏮
                </button>
                <button
                  type="button"
                  className="btn"
                  data-testid="replay-prev"
                  aria-label="Previous step"
                  disabled={busy || k === 0}
                  onClick={() => go(k - 1)}
                >
                  ◀ prev
                </button>
                <span className="scrub-pos num" data-testid="replay-pos">
                  step {k} of {s.length}
                </span>
                <button
                  type="button"
                  className="btn"
                  data-testid="replay-next"
                  aria-label="Next step"
                  disabled={busy || k >= s.length}
                  onClick={() => go(k + 1)}
                >
                  next ▶
                </button>
                <button
                  type="button"
                  className="btn"
                  data-testid="replay-end"
                  aria-label="Last step"
                  disabled={busy || k >= s.length}
                  onClick={() => go(s.length)}
                >
                  ⏭
                </button>
                <input type="range" min={0} max={s.length} value={k} disabled={busy} onChange={(e) => go(Number(e.target.value))} aria-label="Step" />
              </div>
            )}
            {state.error && <p className="error">{state.error}</p>}
            {s && (
              <ol className="replay-steps">
                {s.steps.map((st, i) => (
                  <li key={i} className={i + 1 === k ? 'rs on' : i + 1 < k ? 'rs done' : 'rs'}>
                    <button type="button" className="rs-btn" disabled={busy} onClick={() => go(i + 1)}>
                      <span className="num rs-i">{i + 1}</span>
                      <span className="mono rs-text">{describeStep(st.op, st.args)}</span>
                      <span className={st.ok ? 'rs-rec' : 'rs-rec refused'}>
                        {st.ok ? (st.frontier == null ? 'ok' : n0(st.frontier)) : (st.refusal ?? 'refused').replace(/_/g, ' ')}
                      </span>
                    </button>
                  </li>
                ))}
              </ol>
            )}
            {snap?.step && (
              <p className={snap.step.ok ? 'replay-now' : 'replay-now refused'}>
                Step {k}: <span className="mono">{snap.step.text}</span> was {snap.step.recordedOk ? 'accepted' : 'refused'} when recorded; here it is{' '}
                <strong>{snap.step.ok ? 'accepted' : 'refused'}</strong>.
              </p>
            )}
            {snap?.hits?.ok && (
              <div className="replay-hits">
                {snap.hits.hits.slice(0, 8).map((h) => (
                  <span key={h.nodeId} className="chip quiet">
                    {h.label} · {clip(h.name, 40)} · <span className="num">{n0(h.degree)}</span>
                  </span>
                ))}
              </div>
            )}
            {snap && catalog && (snap.menu || snap.step?.refusal) && (
              <>
                <GraphCanvas frames={snap.frames} menu={snap.menu} busy />
                <MenuPanel
                  catalog={catalog}
                  frames={snap.frames}
                  menu={snap.menu}
                  refused={
                    snap.step && !snap.step.ok && snap.step.refusal
                      ? { op: snap.step.op, args: {}, text: snap.step.text, refusal: snap.step.refusal }
                      : null
                  }
                  busy
                  readOnly
                />
              </>
            )}
            {sel.baselines && Object.keys(sel.baselines).length > 0 && (
              <section className="menu-block">
                <h3 className="block-title">
                  The same question, written as Cypher by the baselines <span className="block-meta">flagged tokens are not in this graph</span>
                </h3>
                {Object.entries(sel.baselines).map(([run, b]) => (
                  <div key={run} className="baseline">
                    <p className="baseline-head">
                      <span className="tag">{run}</span> <span className="mono">{b.model}</span>{' '}
                      <span className={b.correct ? 'mark ok' : 'mark bad'}>
                        {b.correct ? 'correct' : b.error ? b.error.split(':')[0] : (b.reason ?? 'wrong')}
                      </span>
                    </p>
                    <pre className="cypher small">
                      <Flagged cypher={b.cypher} tokens={b.violations.map((v) => v.token).filter(Boolean)} />
                    </pre>
                    {b.violations.length > 0 && (
                      <ul className="violations">
                        {b.violations.slice(0, 6).map((v, i) => (
                          <li key={i}>
                            <span className="mono">{v.token}</span> · {v.detail}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                ))}
              </section>
            )}
          </div>
        )}
      </section>
    </>
  );
}
