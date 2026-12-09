// The walk drawn: one station per walk variable (its frontier narrowing as filters land: 26,768 → 2 → 1), the
// edges taken between them, and around the current station either its sample nodes or, for a single node, its
// ways on. Never the frontier itself: a station stands for every node it holds.
import { lastVar, type Menu } from '@ferrata/core';
import type { Frame } from '../walk';
import type { StepFn } from './MenuPanel';
import { clip, n0 } from '../format';

interface Station {
  v: string;
  label: string;
  sizes: number[];
  capped: boolean;
  via?: { type: string; dir: 'out' | 'in' };
}

function stations(frames: Frame[]): Station[] {
  const out: Station[] = [];
  for (const f of frames) {
    const at = lastVar(f.pattern);
    let s = out.find((x) => x.v === at.v);
    if (!s) {
      const hop = f.pattern.hops.at(-1);
      s = { v: at.v, label: at.label, sizes: [], capped: false, ...(hop && hop.target.v === at.v ? { via: { type: hop.type, dir: hop.dir } } : {}) };
      out.push(s);
    }
    const size = f.menu.at.size;
    if (s.sizes.at(-1) !== size) s.sizes.push(size);
    s.capped = !!f.menu.at.sizeCapped;
  }
  return out;
}

const W = 760;
const H = 230;
const FAN = 230;
const radius = (n: number) => 4 + 2.6 * Math.log10(n + 1);

export function GraphCanvas({ frames, menu, onStep, busy }: { frames: Frame[]; menu: Menu | null; onStep?: StepFn; busy: boolean }) {
  const st = stations(frames);
  if (!st.length || !menu) {
    return (
      <div className="canvas canvas-empty" aria-hidden="true">
        <span>The walk draws here: one station per step, narrowing as values are picked.</span>
      </div>
    );
  }
  const y = H / 2;
  const left = 44;
  const gap = st.length > 1 ? Math.min(190, (W - left - FAN) / (st.length - 1)) : 0;
  const xs = st.map((_, i) => left + i * gap);
  const last = st.length - 1;
  const lx = xs[last]!;
  const size = menu.at.size;
  const fan =
    size > 1
      ? menu.samples.slice(0, 7).map((s) => ({
          key: `n${s.nodeId}`,
          text: clip(s.name ?? `node ${s.nodeId}`, 24),
          n: s.degree,
          step: ['focus', { nodeId: s.nodeId }] as const,
        }))
      : menu.hops.slice(0, 7).map((h) => ({
          key: `h${h.type}${h.dir}${h.label}`,
          text: `${h.dir === 'out' ? '→' : '←'} ${h.type} ${h.label}`,
          n: h.edges,
          step: ['hop', { type: h.type, dir: h.dir, label: h.label }] as const,
        }));
  const spread = Math.min(Math.PI / 2.4, (fan.length - 1) * 0.22);
  const R = 92;

  return (
    <div className="canvas">
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="xMinYMid meet" role="img" aria-label="The walk so far">
        <defs>
          <marker id="arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0,0 L8,4 L0,8 z" className="g-arrow" />
          </marker>
        </defs>
        {st.map((s, i) => {
          if (i === 0 || !s.via) return null;
          const x0 = xs[i - 1]! + radius(st[i - 1]!.sizes.at(-1)!) + 3;
          const x1 = xs[i]! - radius(s.sizes.at(-1)!) - 3;
          const out = s.via.dir === 'out';
          return (
            <g key={`e${s.v}`} className="g-edge">
              <line x1={x0} y1={y} x2={x1} y2={y} markerEnd={out ? 'url(#arrow)' : undefined} markerStart={out ? undefined : 'url(#arrow)'} />
              <text x={(x0 + x1) / 2} y={y - 9} textAnchor="middle" className="g-edge-label">
                {s.via.type}
              </text>
            </g>
          );
        })}
        {fan.map((f, i) => {
          const a = fan.length === 1 ? 0 : -spread + (2 * spread * i) / (fan.length - 1);
          const fx = lx + R * Math.cos(a);
          const fy = y + R * Math.sin(a) * 1.15;
          const [op, args] = f.step;
          return (
            // A pointer shortcut only: the same step is a real button in the menu, so the drawing stays out of the
            // accessibility tree (the svg is one image) and out of the tab order.
            <g key={f.key} className={busy ? 'g-fan' : 'g-fan live'} onClick={() => !busy && onStep?.(op, args as Record<string, unknown>)} aria-hidden="true">
              <line x1={lx} y1={y} x2={fx} y2={fy} className="g-spoke" />
              <circle cx={fx} cy={fy} r={2.6} className="g-sample" />
              <text x={fx + 7} y={fy + 3.5} className="g-sample-label">
                {f.text} <tspan className="g-n">{n0(f.n)}</tspan>
              </text>
            </g>
          );
        })}
        {st.map((s, i) => {
          const n = s.sizes.at(-1)!;
          const current = i === last;
          return (
            <g key={s.v} className={current ? 'g-station current' : 'g-station'}>
              <circle cx={xs[i]} cy={y} r={radius(n)} />
              <text x={xs[i]} y={y + radius(n) + 15} textAnchor="middle" className="g-label">
                {s.label} <tspan className="g-var">{s.v}</tspan>
              </text>
              <text x={xs[i]} y={y + radius(n) + 29} textAnchor="middle" className="g-sizes">
                {s.sizes.map((x) => n0(x)).join(' → ')}
                {s.capped ? '+' : ''}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}
