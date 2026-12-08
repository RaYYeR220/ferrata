// The landing at /: one claim, two calls to action, one proof line, and one living object (the field, field.ts).
// Every number on the page comes from data.json or, for the eval, from eval/results/summary.json at build time.
import { useEffect, useRef } from 'react';
import { mountField } from './field';
import { GRAPH, JURISDICTIONS, MF_JUR, OFFICERS, QUESTION, SIZES, SLICE, WALK, fmt, showParam } from './facts';
import { pct, type EvalHeadline } from './eval';
import { APP, APP_EVAL, APP_REPLAYS, REPO_URL } from './links';

const EVAL: EvalHeadline | null = typeof __FERRATA_EVAL__ === 'undefined' ? null : __FERRATA_EVAL__;
const drawn = JURISDICTIONS.reduce((a, j) => a + j.count, 0);

function Mark() {
  return (
    <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <circle cx="3" cy="15" r="1.6" fill="#f1ece3" />
      <circle cx="10" cy="5" r="1.6" fill="#f1ece3" />
      <circle cx="17" cy="12" r="2.2" fill="#f5a524" />
      <path d="M3 15 L10 5 L17 12" stroke="#f1ece3" strokeOpacity=".55" strokeWidth="1" />
    </svg>
  );
}

function EvalSlot() {
  if (!EVAL) return <code data-testid="eval-slot">eval pending</code>;
  const e = EVAL;
  const title =
    `${e.questions} headline questions, ${e.tier} model. Correct: walked ${pct(e.walked)}, one-shot text2cypher ${pct(e.oneShot)}` +
    (e.agentic !== null ? `, agentic text2cypher ${pct(e.agentic)}` : '') +
    (e.walkedOffSchema !== null && e.oneShotOffSchema !== null
      ? `. Queries with a schema violation (label, type, direction, key, value, syntax): walked ${pct(e.walkedOffSchema)}, one-shot ${pct(e.oneShotOffSchema)}.`
      : '.');
  return (
    <a href={APP_EVAL} data-testid="eval-slot" className="eval" title={title}>
      correct: walked <b>{pct(e.walked)}</b> vs {pct(e.oneShot)} one-shot
      {e.walkedOffSchema !== null && e.oneShotOffSchema !== null ? (
        <>
          {' '}
          · off-schema {pct(e.walkedOffSchema)} vs {pct(e.oneShotOffSchema)}
        </>
      ) : null}
    </a>
  );
}

export function Landing() {
  const hero = useRef<HTMLElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const tag = useRef<HTMLDivElement>(null);
  const tip = useRef<HTMLDivElement>(null);
  const copy = useRef<HTMLDivElement>(null);
  const fieldSlot = useRef<HTMLDivElement>(null);
  const cardSlot = useRef<HTMLDivElement>(null);
  const asked = useRef<HTMLParagraphElement>(null);
  const unit = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const h = mountField({
      hero: hero.current!,
      canvas: canvas.current!,
      tag: tag.current!,
      tip: tip.current!,
      copy: copy.current!,
      fieldSlot: fieldSlot.current!,
      cardSlot: cardSlot.current!,
      asked: asked.current!,
      unit: unit.current!,
    });
    return () => h.destroy();
  }, []);

  return (
    <div className="landing">
      <div className="grain" aria-hidden="true" />
      <section className="hero" ref={hero} data-testid="hero">
        <canvas
          ref={canvas}
          className="field"
          data-testid="field"
          role="img"
          aria-label={`The ICIJ Offshore Leaks graph as a field: the top 20 jurisdiction codes as islands of dots, one dot per 50 Entity nodes. An agent's walk runs through it as a thin amber thread, from MOSSACK FONSECA & CO. in Panama to its companies in the British Virgin Islands and the officers who hold their shares.`}
        />
        <div className="pool a" aria-hidden="true" />
        <div className="pool b" aria-hidden="true" />

        <nav className="nav" aria-label="Site">
          <a className="brand" href="./" aria-label="Ferrata, home">
            <Mark />
            Ferrata
          </a>
          <div className="links">
            <a href={APP}>Walk</a>
            <a href={APP_REPLAYS}>Replay</a>
            <a href={APP_EVAL}>Eval</a>
            <a href={REPO_URL}>GitHub</a>
          </div>
          <a className="open" href={APP}>
            Open the workbench
          </a>
        </nav>

        <div className="copy" ref={copy}>
          <h1 className="rv">
            Agents that walk the graph <br />
            can’t make it up.
          </h1>
          <p className="sub rv d1">
            Ferrata serves an agent the real menu at every node (relationship types, counts, actual values) and compiles its walk into one Cypher
            query over the whole graph. Runs in this tab on Relate.
          </p>
          <div className="ctas rv d2">
            <a className="btn primary" href={APP} data-testid="cta-walk">
              <i aria-hidden="true" />
              Walk the Panama Papers
            </a>
            <a className="btn ghost" href={APP_REPLAYS} data-testid="cta-replay">
              Replay an agent’s walk
            </a>
          </div>
          <p className="proof rv d3" data-testid="proof">
            Workbench in this tab: Relate WASM over a story-centred slice of <b>{fmt(SLICE.nodes)}</b> nodes · full graph (
            <b>{fmt(GRAPH.nodes)}</b> nodes) via <code>ferrata ui</code> · Neo4j’s text2cypher questions: <EvalSlot />
          </p>
        </div>

        <div className="field-slot" ref={fieldSlot} aria-hidden="true" />
        <p className="asked rv d4" ref={asked}>
          asked: <b>“{QUESTION}”</b>
        </p>
        <div className="card-slot" ref={cardSlot}>
          <div className="tag" ref={tag} aria-hidden="true" data-testid="menu-card" />
        </div>
        <div className="tip" ref={tip} role="tooltip" data-testid="island-tip" />

        <p className="legend rv d4">
          <span ref={unit}>1 dot = 50 Entity nodes</span> · {fmt(drawn)} of {fmt(GRAPH.entities)} in the 20 codes drawn ·{' '}
          {fmt(GRAPH.elsewhere.total)} elsewhere, not drawn
        </p>

        <div className="sr-only">
          <h2>The walk in the picture</h2>
          <p>{QUESTION}</p>
          <ol>
            <li>
              {fmt(SIZES[0]!)} Intermediary nodes. {GRAPH.namesakeTotal} are named MOSSACK FONSECA…; two share the exact name MOSSACK FONSECA & CO.
              Pick the one in Panama, with {fmt(WALK.mfEdge.edges)} companies.
            </li>
            <li>Its only way out: intermediary_of to {fmt(SIZES[2]!)} Entity nodes. INCORPORATED_IN is refused: no such relationship type.</li>
            <li>
              Value menu e1.jurisdiction: {MF_JUR.slice(0, 3).map((r) => `${r.value} ${fmt(r.count)}`).join(', ')} and {MF_JUR.length - 3} more.
              'British Virgin Islands' is refused: the real value is 'BVI'.
            </li>
            <li>Value menu e1.status: Shelf company {fmt(SIZES[4]!)}.</li>
            <li>
              officer_of to {SIZES[5]} officers: {OFFICERS.map((o) => `${o.name} (${o.companies})`).join(', ')}.
            </li>
          </ol>
          <p>The walk compiles to one Cypher statement:</p>
          <pre>{WALK.cypher}</pre>
          <p>
            Parameters:{' '}
            {Object.entries(WALK.params)
              .map(([k, v]) => `${k} = ${showParam(v)}`)
              .join(', ')}
            . PROFILE on the slice: {fmt(WALK.profile.dbHits)} db hits, {WALK.profile.ms} ms.
          </p>
        </div>
      </section>

      <footer className="foot">
        <p>
          There are legitimate uses for offshore companies and trusts. We do not intend to suggest or imply that any persons, companies or other
          entities included in the ICIJ Offshore Leaks Database have broken the law or otherwise acted improperly.
        </p>
        <p>
          Data: ICIJ Offshore Leaks Database (ODbL; contents CC BY-SA), whole-graph counts read 2026-12-08 from the Neo4j Labs demo graph. Questions:
          Neo4j text2cypher-2025v1 (Apache-2.0). Engine: Relate 1.5.0. <a href={REPO_URL}>Source on GitHub</a>.
        </p>
      </footer>
    </div>
  );
}
