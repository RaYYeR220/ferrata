// The cursor stage: where the walk stands, every real way out (rel type, direction, target label, exact count),
// the real values of its properties with counts, sample nodes, and a free-text field that the store answers with
// a refusal and a fix-it when the guess is not real. Nothing that does not exist is ever rendered as an option.
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { lastVar, type Catalog, type HopOption, type Menu, type PropFacet, type Scalar } from '@ferrata/core';
import type { Attempt, Frame } from '../walk';
import { clip, n0, showValue } from '../format';

export type StepFn = (op: string, args: Record<string, unknown>) => void;

interface Props {
  catalog: Catalog;
  frames: Frame[];
  menu: Menu | null;
  refused: Attempt | null;
  busy: boolean;
  /** Replays show the stage without letting it be clicked. */
  readOnly?: boolean;
  onStep?: StepFn;
  onBack?: (index: number) => void;
}

const OPS = ['=', '<>', 'IN', 'CONTAINS', 'STARTS WITH', '>', '>=', '<', '<=', 'IS NULL', 'IS NOT NULL'] as const;

/** Share of the widest option, on a log scale (counts span 1 to 1.7M). */
const logPct = (n: number, max: number) => (max <= 1 ? 100 : Math.max(3, (Math.log10(n + 1) / Math.log10(max + 1)) * 100));

export function Breadcrumb({ frames, onBack, busy }: { frames: Frame[]; onBack?: (i: number) => void; busy: boolean }) {
  if (!frames.length) return null;
  return (
    <nav className="crumbs" aria-label="Walk so far">
      {frames.map((f, i) => {
        const current = i === frames.length - 1;
        return (
          <button
            key={i}
            type="button"
            className={current ? 'crumb current' : 'crumb'}
            disabled={current || busy || !onBack}
            title={current ? 'Where the walk stands' : 'Back to here'}
            onClick={() => onBack?.(i)}
          >
            <span className="crumb-text">{f.op === 'start' ? lastVar(f.pattern).label : f.text}</span>
            <span className="crumb-n">
              {n0(f.menu.at.size)}
              {f.menu.at.sizeCapped ? '+' : ''}
            </span>
          </button>
        );
      })}
    </nav>
  );
}

function RefusalRow({ refused, onStep, busy, readOnly }: { refused: Attempt; onStep?: StepFn; busy: boolean; readOnly?: boolean }) {
  const r = refused.refusal;
  const fn = refused.op === 'filterRel' ? 'filterRel' : 'filter';
  const sug = (r.suggestions ?? []).slice(0, 8) as Record<string, unknown>[];
  const el = useRef<HTMLDivElement>(null);
  // A block body: scrollIntoView returns a Promise in current browsers, which must not become the effect's cleanup.
  useEffect(() => {
    el.current?.scrollIntoView?.({ block: 'nearest' });
  }, [refused]);
  return (
    <div className="refusal" data-testid="refusal" role="status" ref={el}>
      <div className="refusal-head">
        <span className="dot" aria-hidden="true" />
        <s className="refusal-step">{refused.text}</s>
        <span className="refusal-code">refused · {r.code.replace(/_/g, ' ')}</span>
      </div>
      <p className="refusal-msg">{r.message}</p>
      {sug.length > 0 && (
        <div className="fixits">
          <span className="fixits-label">Fix-it</span>
          {sug.map((s, i) => {
            if ('value' in s && 'key' in s) {
              const value = s.value as Scalar;
              return (
                <button
                  key={i}
                  type="button"
                  className="chip fixit"
                  data-testid="fixit"
                  data-value={String(value)}
                  disabled={busy || readOnly}
                  onClick={() => onStep?.(fn, { key: s.key, op: '=', value })}
                >
                  <span className="mono">
                    {String(s.key)} = {showValue(value)}
                  </span>
                  {typeof s.count === 'number' && <span className="chip-n">{n0(s.count)}</span>}
                </button>
              );
            }
            if ('type' in s && 'dir' in s) {
              return (
                <button
                  key={i}
                  type="button"
                  className="chip fixit"
                  data-testid="fixit"
                  data-value={String(s.type)}
                  disabled={busy || readOnly}
                  onClick={() => onStep?.('hop', { type: s.type, dir: s.dir, label: s.label })}
                >
                  <span className="mono">
                    {s.dir === 'in' ? '←' : '→'} {String(s.type)} {String(s.label ?? '')}
                  </span>
                  {typeof s.nodes === 'number' && <span className="chip-n">{n0(s.nodes)}</span>}
                </button>
              );
            }
            if ('label' in s && 'count' in s) {
              return (
                <button
                  key={i}
                  type="button"
                  className="chip fixit"
                  data-testid="fixit"
                  data-value={String(s.label)}
                  disabled={busy || readOnly}
                  onClick={() => onStep?.('start', { label: s.label })}
                >
                  <span className="mono">{String(s.label)}</span>
                  <span className="chip-n">{n0(s.count as number)}</span>
                </button>
              );
            }
            if ('key' in s) {
              return (
                <span key={i} className="chip quiet mono" data-testid="fixit" data-value={String(s.key)}>
                  {String(s.key)}
                </span>
              );
            }
            return null;
          })}
        </div>
      )}
    </div>
  );
}

function HopRow({ h, max, onStep, disabled }: { h: HopOption; max: number; onStep?: StepFn; disabled: boolean }) {
  const go = () => onStep?.('hop', { type: h.type, dir: h.dir, label: h.label });
  return (
    <div className="hop">
      <button
        type="button"
        className="hop-row"
        data-testid="hop"
        data-type={h.type}
        data-dir={h.dir}
        data-label={h.label}
        disabled={disabled}
        onClick={go}
        title={h.approx ? 'Count from the catalog: an upper bound for this frontier' : `${n0(h.nodes)} frontier nodes have this hop`}
      >
        <span className="hop-dir">{h.dir}</span>
        <span className="hop-type mono">{h.type}</span>
        <span className="hop-target">
          {h.dir === 'out' ? '→' : '←'} {h.label}
        </span>
        <span className="hop-count num">
          {h.approx ? '≤ ' : ''}
          {n0(h.edges)}
        </span>
        <span className="hop-bar" aria-hidden="true">
          <i style={{ width: `${logPct(h.edges, max)}%` }} />
        </span>
      </button>
      {h.relProps.length > 0 && (
        <div className="hop-values">
          {h.relProps.map((rp) => (
            <span key={rp.key} className="hop-values-row">
              <span className="facet-key mono">{rp.key}</span>
              {rp.top.slice(0, 5).map((t) => (
                <button
                  key={String(t.value)}
                  type="button"
                  className="chip"
                  data-testid="hop-relvalue"
                  disabled={disabled}
                  title={`Hop, then keep only edges with ${rp.key} = ${showValue(t.value)}`}
                  onClick={async () => {
                    onStep?.('hop+filterRel', { type: h.type, dir: h.dir, label: h.label, key: rp.key, value: t.value });
                  }}
                >
                  {clip(String(t.value), 28)} <span className="chip-n">{n0(t.count)}</span>
                </button>
              ))}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

function Facet({ f, size, onStep, disabled }: { f: PropFacet; size: number; onStep?: StepFn; disabled: boolean }) {
  return (
    <div className="facet" data-key={f.key}>
      <div className="facet-head">
        <span className="facet-key mono">{f.key}</span>
        <span className="facet-meta">
          {Math.round(f.fill * 100)}% filled · {f.kind}
          {f.approx ? ' · sampled' : ''}
        </span>
      </div>
      <div className="facet-values">
        {f.top?.map((t) => (
          <button
            key={String(t.value)}
            type="button"
            className={t.count === size ? 'chip all' : 'chip'}
            data-testid="facet-value"
            data-key={f.key}
            data-value={String(t.value)}
            disabled={disabled}
            onClick={() => onStep?.('filter', { key: f.key, op: '=', value: t.value })}
          >
            {clip(String(t.value), 40)} <span className="chip-n">{n0(t.count)}</span>
          </button>
        ))}
        {f.examples?.map((v, i) => (
          <span key={i} className="chip quiet" title="An example value (text keys are not grouped)">
            e.g. {clip(String(v), 36)}
          </span>
        ))}
      </div>
    </div>
  );
}

/** Text from the value box, typed as the key holds it. */
function coerce(kind: string | undefined, text: string): Scalar {
  const t = text.trim();
  if (kind === 'number' && t !== '' && Number.isFinite(Number(t))) return Number(t);
  if (kind === 'bool' && (t === 'true' || t === 'false')) return t === 'true';
  return text;
}

function Freeform({ catalog, menu, frames, onStep, busy }: { catalog: Catalog; menu: Menu; frames: Frame[]; onStep?: StepFn; busy: boolean }) {
  const pattern = frames.at(-1)?.pattern;
  const label = menu.at.label;
  const nodeKeys = catalog.props
    .filter((p) => p.ownerKind === 'node' && p.owner === label)
    .sort((a, b) => b.fill - a.fill || a.key.localeCompare(b.key));
  const lastHop = pattern?.hops.at(-1);
  const relKeys = lastHop ? catalog.props.filter((p) => p.ownerKind === 'rel' && p.owner === lastHop.type) : [];
  const [key, setKey] = useState(nodeKeys[0]?.key ?? '');
  const [op, setOp] = useState<string>('=');
  const [value, setValue] = useState('');
  const [hop, setHop] = useState('');
  const isRel = key.startsWith('rel:');
  const bare = isRel ? key.slice(4) : key;
  const kind = (isRel ? relKeys : nodeKeys).find((p) => p.key === bare)?.kind;
  const nullOp = op === 'IS NULL' || op === 'IS NOT NULL';

  const submitValue = (e: FormEvent) => {
    e.preventDefault();
    if (!bare || (!nullOp && value === '')) return;
    const v = nullOp ? undefined : op === 'IN' ? value.split(',').map((x) => coerce(kind, x.trim())) : coerce(kind, value);
    onStep?.(isRel ? 'filterRel' : 'filter', { key: bare, op, ...(nullOp ? {} : { value: v }) });
  };
  const submitHop = (e: FormEvent) => {
    e.preventDefault();
    const [type, dir, target] = hop.trim().split(/\s+/);
    if (!type) return;
    onStep?.('hop', { type, dir: dir === 'in' ? 'in' : 'out', ...(target ? { label: target } : {}) });
  };

  return (
    <div className="freeform">
      <form className="freeform-row" onSubmit={submitValue}>
        <span className="freeform-label">Filter</span>
        <select data-testid="value-key" aria-label="Property" value={key} onChange={(e) => setKey(e.target.value)} disabled={busy}>
          <optgroup label={`${label} ${menu.at.v}`}>
            {nodeKeys.map((p) => (
              <option key={p.key} value={p.key}>
                {p.key}
              </option>
            ))}
          </optgroup>
          {relKeys.length > 0 && (
            <optgroup label={`edge ${lastHop!.r} (${lastHop!.type})`}>
              {relKeys.map((p) => (
                <option key={p.key} value={`rel:${p.key}`}>
                  {p.key}
                </option>
              ))}
            </optgroup>
          )}
        </select>
        <select data-testid="value-op" aria-label="Operator" value={op} onChange={(e) => setOp(e.target.value)} disabled={busy}>
          {OPS.map((o) => (
            <option key={o}>{o}</option>
          ))}
        </select>
        <input
          data-testid="value-input"
          aria-label="Value"
          placeholder={nullOp ? 'no value' : op === 'IN' ? 'a, b, c' : 'type a value; the store checks it'}
          value={value}
          disabled={busy || nullOp}
          onChange={(e) => setValue(e.target.value)}
        />
        <button type="submit" className="btn" disabled={busy}>
          Apply
        </button>
      </form>
      <form className="freeform-row" onSubmit={submitHop}>
        <span className="freeform-label">Hop</span>
        <input
          data-testid="hop-input"
          aria-label="Relationship type"
          placeholder="type [out|in] [Label], e.g. INCORPORATED_IN"
          value={hop}
          disabled={busy}
          onChange={(e) => setHop(e.target.value)}
        />
        <button type="submit" className="btn" disabled={busy}>
          Hop
        </button>
      </form>
    </div>
  );
}

export function MenuPanel({ catalog, frames, menu, refused, busy, readOnly, onStep, onBack }: Props) {
  if (!menu) {
    return (
      <div className="stage-empty">
        {refused ? <RefusalRow refused={refused} onStep={onStep} busy={busy} readOnly={readOnly} /> : null}
        <p>Search a name, or start from a whole label. The menu shows every real way on from where the walk stands.</p>
      </div>
    );
  }
  const disabled = busy || !!readOnly;
  const size = menu.at.size;
  const maxEdges = Math.max(1, ...menu.hops.map((h) => h.edges));
  const single = size === 1 ? menu.samples[0] : undefined;
  const extra = frames.at(-1)?.extra ?? [];
  const pinned = [...menu.props, ...extra].filter((f) => f.top && f.top.length === 1 && f.top[0]!.count === size);
  return (
    <div className="stage">
      <Breadcrumb frames={frames} onBack={readOnly ? undefined : onBack} busy={busy} />
      <div className="card">
        <div className="card-head">
          <span className="label-chip">{menu.at.label}</span>
          <span className="mono var">{menu.at.v}</span>
          <span className="card-size">
            <strong className="num" data-testid="frontier-size">
              {n0(size)}
              {menu.at.sizeCapped ? '+' : ''}
            </strong>{' '}
            {size === 1 ? 'node' : 'nodes'}
          </span>
          {menu.sampled && (
            <span className="card-note">
              facets from the first {n0(menu.sampled.used)} of {n0(menu.sampled.of)}
              {menu.at.sizeCapped ? '+' : ''}
            </span>
          )}
        </div>
        {single && (
          <div className="card-node">
            <span className="card-name">{single.name ?? `node ${single.nodeId}`}</span>
            <span className="mono card-id">node_id {single.nodeId}</span>
            <span className="card-chips">
              {pinned.slice(0, 6).map((f) => (
                <span key={f.key} className="chip quiet">
                  <span className="mono">{f.key}</span> {clip(String(f.top![0]!.value), 32)}
                </span>
              ))}
            </span>
          </div>
        )}
      </div>

      <section className="menu-block">
        <h3 className="block-title">
          Ways on{' '}
          <span className="block-meta">
            {menu.hops.length} real {menu.hops.length === 1 ? 'option' : 'options'} · edges
          </span>
        </h3>
        {menu.hops.length === 0 ? (
          <p className="muted">No relationship leaves this frontier.</p>
        ) : (
          <div className="hops">
            {menu.hops.map((h) => (
              <HopRow key={`${h.type}:${h.dir}:${h.label}`} h={h} max={maxEdges} onStep={onStep} disabled={disabled} />
            ))}
          </div>
        )}
      </section>

      {refused && <RefusalRow refused={refused} onStep={onStep} busy={busy} readOnly={readOnly} />}

      {!readOnly && <Freeform key={`${menu.at.v}:${menu.at.label}`} catalog={catalog} menu={menu} frames={frames} onStep={onStep} busy={busy} />}

      <section className="menu-block">
        <h3 className="block-title">
          Values here <span className="block-meta">real values with counts · click to keep only those</span>
        </h3>
        <div className="facets">
          {menu.props.map((f) => (
            <Facet key={f.key} f={f} size={size} onStep={onStep} disabled={disabled} />
          ))}
        </div>
      </section>

      {extra.length > 0 && (
        <section className="menu-block">
          <h3 className="block-title">
            Other keys here <span className="block-meta">enum keys past the menu's twelve, counted over this frontier</span>
          </h3>
          <div className="facets">
            {extra.map((f) => (
              <Facet key={f.key} f={f} size={size} onStep={onStep} disabled={disabled} />
            ))}
          </div>
        </section>
      )}

      {menu.samples.length > 0 && size > 1 && (
        <section className="menu-block">
          <h3 className="block-title">
            Sample nodes <span className="block-meta">by goal words, then degree</span>
          </h3>
          <div className="samples">
            {menu.samples.map((s) => (
              <button
                key={s.nodeId}
                type="button"
                className="sample"
                data-testid="sample"
                disabled={disabled}
                onClick={() => onStep?.('focus', { nodeId: s.nodeId })}
                title="Focus this node"
              >
                <span className="sample-name">{s.name ?? `node ${s.nodeId}`}</span>
                <span className="mono sample-id">{s.nodeId}</span>
                <span className="num sample-deg">{n0(s.degree)}</span>
              </button>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
