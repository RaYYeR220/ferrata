// The workbench: one screen, three columns and a bottom drawer. Left: search and the walk ledger. Centre: the
// cursor stage. Right: the compiled query. Drawer: the eval scoreboard. Tabs switch what the left and centre hold.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { FindHit } from '@ferrata/core';
import { confirmWalkAt, postWalk } from '@ferrata/engine-http';
import type { BootProgress } from '@ferrata/engine-wasm';
import { BASE, openEngine, probeServer, seedSummary, type OpenedEngine } from '../engine';
import { evalRunOf, type ReplayItem } from '../replay';
import { specFor, WalkSession, type Shape, type WalkContext } from '../walk';
import { n0 } from '../format';
import { Scoreboard, type ResultsIndex } from '../eval/Scoreboard';
import { CypherPanel } from './CypherPanel';
import { GraphCanvas } from './GraphCanvas';
import { MenuPanel } from './MenuPanel';
import { Search } from './Search';
import { newReplayState, Replays } from './Replays';
import { Connect, newConnectState } from './Connect';
import { portable, Routes, type RouteRow } from './Routes';
import { ErrorBoundary } from './ErrorBoundary';

type Tab = 'walk' | 'connect' | 'replays' | 'routes' | 'eval';
const TABS: { id: Tab; label: string }[] = [
  { id: 'walk', label: 'Walk' },
  { id: 'connect', label: 'Connect' },
  { id: 'replays', label: 'Replays' },
  { id: 'routes', label: 'Routes' },
  { id: 'eval', label: 'Eval' },
];
const tabFromHash = (): Tab => {
  const h = window.location.hash.slice(1);
  return TABS.some((t) => t.id === h) ? (h as Tab) : 'walk';
};

type BootStatus = 'probing' | 'booting' | 'ready' | 'failed';
interface Boot {
  status: BootStatus;
  mode: 'http' | 'wasm' | null;
  banner: string | null;
  progress: BootProgress | null;
  error: string | null;
}

type Saved = { walkId: string; routeId: string | null; steps: number; confirmed?: boolean } | { error: string };

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

const PHASES: { id: BootProgress['phase']; label: string; from: number; to: number }[] = [
  { id: 'manifest', label: 'manifest', from: 0, to: 0.02 },
  { id: 'nodes', label: 'nodes', from: 0.02, to: 0.5 },
  { id: 'rels', label: 'relationships', from: 0.5, to: 0.9 },
  { id: 'indexes', label: 'indexes', from: 0.9, to: 0.97 },
  { id: 'catalog', label: 'catalog', from: 0.97, to: 1 },
];

function BootPanel({ boot }: { boot: Boot }) {
  const p = boot.progress;
  const at = PHASES.findIndex((x) => x.id === p?.phase);
  const ph = PHASES[at];
  const frac = !p ? 0 : p.phase === 'ready' ? 1 : ph ? ph.from + (ph.to - ph.from) * (p.total ? p.loaded / p.total : 0) : 0;
  return (
    <div className="boot" data-testid="boot-progress" role="status" aria-live="polite">
      {boot.status === 'failed' ? (
        <>
          <p className="boot-title">The engine did not start.</p>
          <p className="error">{boot.error}</p>
          <button type="button" className="btn" onClick={() => window.location.reload()}>
            Reload
          </button>
        </>
      ) : (
        <>
          <p className="boot-title">
            {boot.mode === 'http'
              ? 'Connecting to ferrata ui…'
              : boot.mode === 'wasm'
                ? 'Loading the browser slice into Relate WASM, in this tab'
                : 'Looking for a local engine…'}
          </p>
          {boot.mode === 'wasm' && (
            <>
              <div className="bar" aria-hidden="true">
                <i style={{ width: `${Math.round(frac * 100)}%` }} />
              </div>
              <ol className="phases">
                {PHASES.map((x, i) => (
                  <li key={x.id} className={i < at || p?.phase === 'ready' ? 'done' : i === at ? 'now' : ''}>
                    {x.label}
                    {i === at && p && p.total > 1 ? (
                      <span className="num">
                        {' '}
                        {n0(p.loaded)} / {n0(p.total)}
                      </span>
                    ) : null}
                  </li>
                ))}
              </ol>
              <p className="muted small">About 12–15 s. Replays and the eval scoreboard work meanwhile.</p>
            </>
          )}
        </>
      )}
    </div>
  );
}

export function Workbench() {
  const [boot, setBoot] = useState<Boot>({ status: 'probing', mode: null, banner: null, progress: null, error: null });
  const [opened, setOpened] = useState<OpenedEngine | null>(null);
  const ctx: WalkContext | null = useMemo(
    () => (opened ? { engine: opened.engine, catalog: opened.catalog, remote: opened.remote } : null),
    [opened],
  );
  const [tab, setTabState] = useState<Tab>(tabFromHash);
  const [, setTick] = useState(0);
  const bump = useCallback(() => setTick((t) => t + 1), []);

  const walk = useRef<WalkSession | null>(null);
  const search = useRef<{ session: WalkSession | null; text: string; label?: string }>({ session: null, text: '' });
  const busyRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const [shape, setShape] = useState<Shape>('count');
  const [answerShape, setAnswerShape] = useState<Shape>('count');
  const [goal, setGoal] = useState('');
  const [refusedTotal, setRefusedTotal] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [saved, setSaved] = useState<Saved | null>(null);
  const replay = useRef(newReplayState());
  const connect = useRef(newConnectState());
  const [results, setResults] = useState<ResultsIndex | null>(null);
  const [resultsError, setResultsError] = useState<string | null>(null);
  const [evalWalks, setEvalWalks] = useState<ReplayItem[] | null>(null);
  const [drawer, setDrawer] = useState(false);
  /**
   * Bumped to rebuild a pane from fresh state: a boundary's reset, and (for the walk) every new walk. Each
   * boundary is keyed on its counter, so a reset remounts the pane instead of re-rendering the broken children.
   */
  const [resets, setResets] = useState({ walk: 0, replays: 0, connect: 0, routes: 0, eval: 0 });
  const remount = (pane: keyof typeof resets) => setResets((r) => ({ ...r, [pane]: r[pane] + 1 }));
  /** The walk pane broke on the current walk: a fresh search drops that walk. */
  const walkBroken = useRef(false);

  const setTab = (t: Tab) => {
    window.history.replaceState(null, '', `#${t}`);
    setTabState(t);
  };
  useEffect(() => {
    const on = () => setTabState(tabFromHash());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);

  // Engine: HTTP when ferrata ui answers /meta, else WASM over the seed (with the banner shown at once).
  useEffect(() => {
    let live = true;
    (async () => {
      const meta = await probeServer();
      const seed = meta ? null : await seedSummary();
      if (!live) return;
      setBoot((b) => ({
        ...b,
        status: 'booting',
        mode: meta ? 'http' : 'wasm',
        banner: meta ? meta.banner.replace(/^browser slice/, 'slice') : (seed?.banner ?? null),
      }));
      try {
        const o = await openEngine(meta, (progress) => live && setBoot((b) => ({ ...b, progress })));
        if (!live) return;
        if (o.info.bootMs !== undefined) document.documentElement.dataset.bootMs = String(o.info.bootMs);
        setOpened(o);
        setBoot((b) => ({ ...b, status: 'ready', banner: o.info.banner }));
      } catch (e) {
        if (live) setBoot((b) => ({ ...b, status: 'failed', error: message(e) }));
      }
    })();
    return () => {
      live = false;
    };
  }, []);

  // Static data: usable before the engine is up.
  useEffect(() => {
    fetch(`${BASE}results/index.json`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`results/index.json: ${r.status}`))))
      .then((x: ResultsIndex) => setResults(x))
      .catch((e) => setResultsError(message(e)));
    fetch(`${BASE}results/walks.json`)
      .then((r) => (r.ok ? r.json() : []))
      .then((xs: any[]) =>
        setEvalWalks(
          xs.map((w) => ({
            id: `eval:${w.run}:${w.qid}`,
            source: 'eval' as const,
            goal: w.question || w.qid,
            method: w.method,
            model: w.model ?? null,
            outcome: w.outcome ?? null,
            steps: w.steps.length,
            questionId: w.qid,
            correct: w.correct,
            at: null,
            cypher: w.cypher ?? null,
            recorded: w.steps,
            baselines: w.baselines,
            tokens: { in: w.tokensIn, out: w.tokensOut },
          })),
        ),
      )
      .catch(() => setEvalWalks([]));
  }, []);

  /** A run's label as the README's columns name it ("Small · v2", "Strong · v2"); FR is the first FR run, on the v2 engine. */
  const evalRunLabel = (run: string) => {
    const col = results?.columns?.find((c) => Object.values(c.runs).includes(run));
    return run.startsWith('small-FR') ? 'FR (v2 engine)' : (col?.label ?? run);
  };
  /** The eval's verdict for a replay item (from the results, not from the ledger's `confirmed`). */
  const evalInfo = (it: ReplayItem) => {
    const ev = it.source === 'eval' ? { run: it.id.split(':')[1]!, qid: it.questionId } : evalRunOf(it.runId);
    if (!ev) return null;
    const qid = ev.qid ?? it.questionId;
    const v = results?.runs.find((r) => r.name === ev.run)?.byQ[qid ?? ''];
    return { label: evalRunLabel(ev.run), correct: it.source === 'eval' ? it.correct : v ? v.c : null };
  };

  /** Runs one action at a time; refusals it causes count toward the session tally. */
  const act = async (fn: () => Promise<void>, session?: () => WalkSession | null) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    const s0 = session?.() ?? walk.current;
    const before = s0?.refusedCount ?? 0;
    try {
      await fn();
    } catch (e) {
      setError(message(e));
    } finally {
      const s1 = session?.() ?? walk.current;
      const delta = s1 === s0 ? (s1?.refusedCount ?? 0) - before : (s1?.refusedCount ?? 0);
      if (delta > 0) setRefusedTotal((n) => n + delta);
      busyRef.current = false;
      setBusy(false);
      bump();
    }
  };

  const newWalk = (s: WalkSession) => {
    walk.current = s;
    walkBroken.current = false;
    remount('walk');
    setSaved(null);
    setShape('count');
  };

  const onSearch = (text: string, label?: string) =>
    act(
      async () => {
        if (!ctx) return;
        const s = new WalkSession(ctx, goal);
        search.current = { session: s, text, label };
        setSearchError(null);
        if (walkBroken.current) {
          walk.current = null;
          walkBroken.current = false;
          remount('walk');
        }
        try {
          await s.find(text, label, 12);
        } catch (e) {
          // Not "no node has these words": the search itself failed, so say that.
          s.hits = null;
          setSearchError(message(e));
        }
      },
      () => search.current.session,
    );

  const onPick = (hit: FindHit) =>
    act(async () => {
      if (!ctx) return;
      let s = search.current.session;
      // A second pick from the same list starts a fresh walk (with its own find), so each walk records one story.
      if (!s || s.frames.length > 0 || s === walk.current) {
        s = new WalkSession(ctx, goal);
        await s.find(search.current.text, search.current.label, 12);
        search.current.session = s;
      }
      newWalk(s);
      await s.pick(hit);
    });

  const onStart = (label: string) =>
    act(async () => {
      if (!ctx) return;
      const s = new WalkSession(ctx, goal);
      newWalk(s);
      await s.step('start', { label });
    });

  const onStep = (op: string, args: Record<string, unknown>) =>
    act(async () => {
      const s = walk.current;
      if (!s) return;
      if (op === 'hop+filterRel') {
        const r = await s.step('hop', { type: args.type, dir: args.dir, label: args.label });
        if (r.ok) await s.step('filterRel', { key: args.key, op: '=', value: args.value });
        return;
      }
      await s.step(op, args);
    });

  const onBack = (i: number) => act(async () => walk.current?.backTo(i));

  const onRun = () =>
    act(async () => {
      const s = walk.current;
      if (!s?.pattern || !ctx) return;
      setAnswerShape(shape);
      const r = await s.step('answer', specFor(shape, s.pattern, ctx.catalog));
      if (!r.ok) setError(r.refusal.message);
    });

  const onSave = () =>
    act(async () => {
      const s = walk.current;
      if (!s) return;
      try {
        const rec = s.record();
        const r = await postWalk(BASE, rec);
        setSaved({ ...r, steps: rec.steps.length });
        replay.current.ledger = null;
      } catch (e) {
        setSaved({ error: message(e) });
      }
    });

  const onConfirm = () =>
    act(async () => {
      if (!saved || 'error' in saved) return;
      await confirmWalkAt(BASE, saved.walkId);
      setSaved({ ...saved, confirmed: true });
    });

  const walkRoute = (r: RouteRow) =>
    act(async () => {
      if (!ctx) return;
      const s = new WalkSession(ctx, r.goal);
      newWalk(s);
      for (const st of r.steps) {
        if (st.op === 'answer' || st.op === 'look') continue;
        const res = await s.step(st.op, st.args);
        if (!res.ok && st.op !== 'find') break;
      }
      setTab('walk');
    });

  const applyRoute = (r: RouteRow) =>
    act(async () => {
      const s = walk.current;
      if (!s) return;
      for (const st of portable(r)) {
        const res = await s.step(st.op, st.args);
        if (!res.ok) break;
      }
      setTab('walk');
    });

  const ready = boot.status === 'ready' && !!ctx;
  const info = opened?.info;
  const s = walk.current;
  const catalog = opened?.catalog ?? null;
  const spec = s?.pattern && catalog ? specFor(shape, s.pattern, catalog) : undefined;
  const compiled = s?.compiled(spec) ?? null;
  const runLabel = info?.mode === 'wasm' ? 'Run in this tab, over the slice' : info?.slice ? 'Run over the slice' : 'Run over the whole graph';

  let right: ReactNode;
  if (tab === 'replays') {
    const snap = replay.current.snap;
    right = (
      <CypherPanel
        cypher={snap?.cypher ?? null}
        params={snap?.params ?? null}
        placeholder={
          replay.current.session
            ? 'No pattern yet at this step: a find returns node ids, a start or focus begins the walk.'
            : 'Pick a walk and step through it.'
        }
        answer={snap?.answer ?? null}
        answerShape={snap?.answer && snap.answer.rows.length === 1 && snap.answer.columns.length === 1 ? 'count' : 'rows'}
        note={replay.current.selected?.cypher ? <p className="muted small">Recorded final query in the ledger: same walk, same statement.</p> : null}
      />
    );
  } else {
    const ledgerFooter =
      info?.mode === 'http' ? (
        info.record ? (
          <div className="ledger-write">
            <button type="button" className="btn" data-testid="save-walk" disabled={!s?.pattern || busy} onClick={onSave}>
              Save walk to the ledger
            </button>
            {saved && 'walkId' in saved && (
              <p className="saved" data-testid="saved-line">
                Walk <span className="mono">{saved.walkId}</span> saved · {n0(saved.steps)} steps
                {saved.routeId ? (
                  <>
                    {' '}
                    · route <span className="mono">{saved.routeId}</span>
                  </>
                ) : null}
                {saved.confirmed ? (
                  ' · confirmed correct'
                ) : (
                  <button type="button" className="link" data-testid="confirm-walk" onClick={onConfirm}>
                    ✓ correct
                  </button>
                )}
              </p>
            )}
            {saved && 'error' in saved && <p className="error small">{saved.error}</p>}
          </div>
        ) : (
          <p className="muted small">Walks are saved to the ledger when the server runs with `ferrata ui --record`.</p>
        )
      ) : info?.mode === 'wasm' ? (
        <p className="muted small">The browser slice is read-only: walks taken here are not saved.</p>
      ) : null;
    right = (
      <CypherPanel
        cypher={compiled?.cypher ?? null}
        params={compiled?.params ?? null}
        placeholder="The walk compiles here, one statement, as it goes."
        shape={shape}
        canGroup={!!s?.pattern?.hops.length}
        onShape={setShape}
        runLabel={runLabel}
        onRun={ready ? onRun : undefined}
        running={busy}
        answer={s?.answer ?? null}
        answerShape={answerShape}
        error={error}
        footer={ledgerFooter}
      />
    );
  }

  const ledgerWalks = replay.current.ledger;
  const summary = results?.runs.length
    ? `${results.runs.length} ${results.runs.length === 1 ? 'run' : 'runs'}: ${results.runs.map((r) => r.name).join(', ')}`
    : 'results pending';

  return (
    <div className="app" data-engine={ready ? 'ready' : boot.status} data-tab={tab}>
      <header className="top">
        <div className="brand">
          <span className="wordmark">Ferrata</span>
          <span className="brand-sub">workbench</span>
        </div>
        <div className="store" title="What this page is walking">
          <span className="engine-chip">
            {boot.mode === 'http' ? 'Relate · ferrata ui' : boot.mode === 'wasm' ? 'Relate WASM · in this tab' : 'Relate'}
          </span>
          <span className="banner" data-testid="mode-banner">
            {boot.banner ?? '…'}
          </span>
          <span className="ro">{info?.record ? 'queries read-only · recording walks' : 'read-only'}</span>
        </div>
        <nav className="tabs" aria-label="Modes">
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              className={tab === t.id ? 'tab on' : 'tab'}
              data-testid={`tab-${t.id}`}
              aria-current={tab === t.id ? 'page' : undefined}
              onClick={() => setTab(t.id)}
            >
              {t.label}
            </button>
          ))}
        </nav>
        <span
          className={refusedTotal ? 'refused-count has' : 'refused-count'}
          data-testid="refused-count"
          title="Steps the store refused, with a fix-it, in this session"
        >
          refused: {refusedTotal} this session
        </span>
      </header>

      {boot.status === 'failed' && (
        <div className="boot-failed" role="alert" data-testid="boot-failed">
          <span>
            The engine did not start{boot.mode === 'wasm' ? ' (Relate WASM, in this tab)' : boot.mode === 'http' ? ' (ferrata ui)' : ''}: {boot.error}
          </span>
          <button type="button" className="btn" onClick={() => window.location.reload()}>
            Reload
          </button>
        </div>
      )}

      {tab === 'eval' ? (
        <main className="main full">
          <ErrorBoundary key={`eval-${resets.eval}`} what="the scoreboard" onReset={() => remount('eval')}>
            <Scoreboard
              data={results}
              error={resultsError}
              onOpenWalk={(qid, run) => {
                const it = evalWalks?.find((w) => w.questionId === qid && w.id === `eval:${run}:${qid}`);
                if (it) {
                  replay.current.selected = it;
                  replay.current.session = null;
                  replay.current.snap = null;
                }
                setTab('replays');
              }}
            />
          </ErrorBoundary>
        </main>
      ) : (
        <main className="main">
          {tab === 'walk' && (
            <>
              <aside className="left pane">
                <Search
                  catalog={catalog}
                  ready={ready}
                  busy={busy}
                  hits={search.current.session?.hits ?? null}
                  query={search.current.text}
                  log={s?.log ?? []}
                  goal={goal}
                  onGoal={setGoal}
                  onSearch={onSearch}
                  onPick={onPick}
                  onStart={onStart}
                  error={searchError}
                />
              </aside>
              <section className="centre pane" aria-busy={busy}>
                {!ready ? (
                  <BootPanel boot={boot} />
                ) : (
                  <ErrorBoundary
                    key={`walk-${resets.walk}`}
                    what="the walk"
                    onError={() => (walkBroken.current = true)}
                    onReset={() => {
                      // The broken frame may be anywhere in the walk: start clean.
                      walk.current = null;
                      walkBroken.current = false;
                      remount('walk');
                    }}
                  >
                    <GraphCanvas frames={s?.frames ?? []} menu={s?.menu ?? null} onStep={onStep} busy={busy} />
                    <MenuPanel
                      catalog={catalog!}
                      frames={s?.frames ?? []}
                      menu={s?.menu ?? null}
                      refused={s?.refused ?? null}
                      busy={busy}
                      onStep={onStep}
                      onBack={onBack}
                    />
                  </ErrorBoundary>
                )}
              </section>
            </>
          )}
          {tab === 'replays' && (
            <ErrorBoundary
              key={`replays-${resets.replays}`}
              what="this replay"
              onReset={() => {
                replay.current = newReplayState();
                remount('replays');
              }}
            >
              <Replays ctx={ctx} catalog={catalog} evalWalks={evalWalks} evalInfo={evalInfo} state={replay.current} onChange={bump} />
            </ErrorBoundary>
          )}
          {tab === 'connect' && (
            <ErrorBoundary
              key={`connect-${resets.connect}`}
              what="Connect"
              onReset={() => {
                connect.current = newConnectState();
                remount('connect');
              }}
            >
              <Connect ctx={ctx} state={connect.current} onChange={bump} onWalk={(w) => (newWalk(w), setTab('walk'), bump())} />
            </ErrorBoundary>
          )}
          {tab === 'routes' && (
            <ErrorBoundary key={`routes-${resets.routes}`} what="Routes" onReset={() => remount('routes')}>
              <Routes engine={ctx?.engine ?? null} canApply={!!s?.pattern} onWalk={walkRoute} onApply={applyRoute} />
            </ErrorBoundary>
          )}
          <aside className="right pane">{right}</aside>
        </main>
      )}

      {tab !== 'eval' && (
        <section className={drawer ? 'drawer open' : 'drawer'} aria-label="Eval scoreboard">
          <button type="button" className="drawer-bar" onClick={() => setDrawer(!drawer)} aria-expanded={drawer}>
            <span className="pane-label">Eval scoreboard</span>
            <span className="muted small">
              {results ? `${n0(results.questions.length)} questions · ${summary}` : 'loading'}
              {ledgerWalks ? ` · ${n0(ledgerWalks.length)} walks in this store's ledger` : ''}
            </span>
            <span className="drawer-toggle">{drawer ? 'close' : 'open'}</span>
          </button>
          {drawer && (
            <div className="drawer-body">
              <ErrorBoundary key={`eval-${resets.eval}`} what="the scoreboard" onReset={() => remount('eval')}>
                <Scoreboard data={results} error={resultsError} />
              </ErrorBoundary>
            </div>
          )}
        </section>
      )}

      <footer className="foot">
        <p>
          There are legitimate uses for offshore companies and trusts. We do not intend to suggest or imply that any persons, companies or other
          entities included in the ICIJ Offshore Leaks Database have broken the law or otherwise acted improperly.
        </p>
        <p className="muted">
          Data: ICIJ Offshore Leaks Database (ODbL; contents CC BY-SA). Questions: Neo4j text2cypher-2025v1 (Apache-2.0). Engine: Relate 1.5.0,{' '}
          {boot.mode === 'wasm' ? 'WASM, in this tab' : boot.mode === 'http' ? 'native, behind ferrata ui' : 'starting'}.
        </p>
      </footer>
    </div>
  );
}
