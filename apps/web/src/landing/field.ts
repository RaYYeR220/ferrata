// The hero object: the ICIJ Offshore Leaks graph as a field. The top 20 jurisdiction codes are dot islands sized by
// their real Entity counts (1 dot = 50 Entities; 100 on narrow screens). An agent's walk runs through it as a thin
// amber thread: MOSSACK FONSECA & CO. (Panama) → its companies (lit dots in every island they sit in) → BVI →
// shelf companies → the officers holding them. A menu card shows the real menu at every step; the narrowing number
// rolls 26,768 → 1 → 4,364 → 1,372 → 612 → 3; the trail then collapses into the one Cypher statement the workbench
// compiles for this walk, with its real PROFILE. Hover an island for its count; click one Mossack Fonseca has
// companies in to walk there instead.
//
// One 2D canvas, sprites per island, DPR-aware, paused when hidden or scrolled away. Reduced motion: the final state.
import { FORKS, GRAPH, JURISDICTIONS, MF_JUR, MF_OTHER, OFFICERS, PICKED_JUR, PICKED_STATUS, SIZES, STATUSES, WALK, fmt, showParam, type Jurisdiction } from './facts';

export interface FieldEls {
  hero: HTMLElement;
  canvas: HTMLCanvasElement;
  tag: HTMLElement;
  tip: HTMLElement;
  copy: HTMLElement;
  /** Stacked layout only: where the field and the card go, below the copy. */
  fieldSlot: HTMLElement;
  cardSlot: HTMLElement;
  /** Wide layout: the card's caption (the question), placed above the card. */
  asked: HTMLElement;
  unit: HTMLElement;
}

export interface FieldHandle {
  destroy(): void;
}

type Pt = [number, number];

interface Island {
  j: Jurisdiction;
  code: string;
  n: number;
  pts: Pt[];
  cx: number;
  cy: number;
  R: number;
  /** MOSSACK FONSECA & CO. (Panama)'s companies here. */
  mf: number | null;
  lit: number[];
  shelf: number[];
  sprite: HTMLCanvasElement;
  x0: number;
  y0: number;
  w: number;
  label: string;
  lx: number;
  ly: number;
  lw: number;
}

interface Thread {
  code: string;
  count: number;
  isl: Island | null;
  a: Pt;
  b: Pt;
  q: Pt;
}

interface Layout {
  W: number;
  H: number;
  s: number;
  P: number;
  wide: boolean;
  U: number;
  islands: Island[];
  origin: Pt;
  threads: Thread[];
  bvi: Island;
  offs: Pt[];
  ox: number;
  oy: number;
  /** Where the card goes: its left/top, and its widths (steps, compiled). */
  dock: { x: number; y: number; w: number; wc: number; maxBottom: number };
  font: number;
  sea: HTMLCanvasElement;
  tagBox?: { x: number; y: number; w: number; h: number };
}

const MF_NAME = 'MOSSACK FONSECA & CO.';
/** Matches landing.css: the wide layout (field behind the copy, card docked) from 1100px. */
const WIDE = matchMedia('(min-width: 1100px)');
const MF_NODE = 11011863;

// ---------------------------------------------------------------- layout tables

/** Wide: a 1440 × 900 design space, scaled uniformly and anchored to the bottom centre of the hero. */
const DESK: Record<string, Pt> = {
  BAH: [150, 452],
  BVI: [225, 728],
  MLT: [1330, 440],
  KNA: [1255, 765],
  XXX: [1370, 625],
  AW: [1182, 552],
  PMA: [455, 790],
  BRB: [1383, 830],
  SEY: [436, 664],
  SAM: [350, 612],
  NIUE: [50, 640],
  BM: [62, 770],
  KY: [1392, 250],
  COOK: [1190, 300],
  ANG: [365, 848],
  VG: [1215, 655],
  HK: [88, 318],
  IM: [1330, 330],
  NEV: [270, 598],
  JE: [60, 240],
  /** MOSSACK FONSECA & CO. (Panama), the walk's origin. */
  O: [530, 642],
  /** Cyprus: 20 of its companies, outside the 20 codes drawn. */
  CYP: [300, 300],
};
/** The design-space band the copy must clear (its top), and the free x-limit right of the card. */
const DESK_BAND = 590;
const DESK_FREE_RIGHT = 1150;
/** The compiled card's widest: its longest line (10.5px mono) plus padding. */
const CARD_WC = 594;

/** Stacked (narrow): a 390 × 360 design space under the copy, scaled to the slot. */
const MOB: Record<string, Pt> = {
  MLT: [48, 62],
  KNA: [142, 66],
  AW: [232, 72],
  BRB: [316, 66],
  BM: [370, 128],
  XXX: [64, 178],
  COOK: [192, 168],
  VG: [228, 160],
  IM: [262, 158],
  JE: [294, 164],
  KY: [334, 184],
  SEY: [150, 255],
  SAM: [266, 246],
  NIUE: [336, 240],
  HK: [30, 262],
  NEV: [108, 238],
  BVI: [64, 352],
  ANG: [166, 302],
  PMA: [212, 365],
  BAH: [322, 350],
  O: [206, 256],
  CYP: [300, 205],
};
/** Wide: labels drawn left of their island (the card sits to their right). */
const LABEL_LEFT = new Set(['ANG']);
const MOB_W = 390;
const MOB_H = 420;

// ---------------------------------------------------------------- helpers

function rng(seed: number): () => number {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const ease = (x: number) => 1 - Math.pow(1 - x, 3);
const easeIO = (x: number) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);
const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Exactly n hex-lattice points inside an organic blob (local lattice units). */
function islandPoints(n: number, seed: number): Pt[] {
  const r = rng(seed);
  const ph = [r() * 6.28, r() * 6.28, r() * 6.28];
  const amp = [0.11 + 0.06 * r(), 0.06 + 0.04 * r(), 0.035];
  const R0 = Math.sqrt((n * 0.866) / Math.PI) + 2;
  const pts: [number, number, number][] = [];
  const J = Math.ceil((R0 * 1.7) / 0.866);
  const I = Math.ceil(R0 * 1.7);
  for (let j = -J; j <= J; j++)
    for (let i = -I; i <= I; i++) {
      const x = i + (j & 1 ? 0.5 : 0);
      const y = j * 0.866;
      const d = Math.hypot(x, y);
      const th = Math.atan2(y, x);
      const sh = 1 + amp[0]! * Math.sin(2 * th + ph[0]!) + amp[1]! * Math.sin(3 * th + ph[1]!) + amp[2]! * Math.sin(5 * th + ph[2]!);
      pts.push([x, y, d / sh + r() * 0.35]);
    }
  pts.sort((a, b) => a[2] - b[2]);
  return pts.slice(0, n).map(([x, y]) => [x, y]);
}

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** The copy's text as line boxes (hero coordinates): headline lines, subline lines, the buttons, the proof lines. */
function copyRects(hr: DOMRect): Box[] {
  const out: Box[] = [];
  const add = (r: DOMRect) => r.width > 0 && out.push({ x: r.left - hr.left, y: r.top - hr.top, w: r.width, h: r.height });
  for (const sel of ['.copy h1', '.copy .sub', '.copy .proof']) {
    const el = document.querySelector(sel);
    if (!el) continue;
    const range = document.createRange();
    range.selectNodeContents(el);
    for (const r of range.getClientRects()) add(r);
  }
  document.querySelectorAll('.copy .btn').forEach((b) => add(b.getBoundingClientRect()));
  return out;
}

const circleHitsBox = (x: number, y: number, r: number, b: Box) => {
  const nx = clamp(x, b.x, b.x + b.w);
  const ny = clamp(y, b.y, b.y + b.h);
  return Math.hypot(x - nx, y - ny) < r;
};

// Canvas ink, as solid colours so contrast is fixed: every label clears 4.5:1 on the ground (#0d0c0a).
const C_INK = '236,228,212';
const C_AMB = '245,165,36';
const LABEL = { rest: '#a39e96', walk: '#d8d2c7', dim: '#8d8982', sel: '#f5a524' };

// ---------------------------------------------------------------- the card

const MF_JUR_TOP = MF_JUR.slice(0, 10);
const mfIn = (code: string) => MF_JUR.find((r) => r.value === code)?.count ?? null;

interface CardRow {
  label: string;
  count: string;
  pick?: boolean;
  /** Not a menu option: a gap, a refused attempt, a note, a result. */
  kind?: 'gap' | 'ref' | 'note' | 'res' | 'twin';
  wide?: boolean;
  /** Shown only once the cursor has taken the picked row (the answer rows). */
  after?: boolean;
}

function rowsHTML(rows: CardRow[], two = false): string {
  const li = rows
    .map((r) => {
      const cls = [r.kind ?? '', r.wide ? 'w' : ''].filter(Boolean).join(' ');
      const pick = r.kind ? '' : ` data-pick="${r.pick ? 1 : 0}"`;
      const after = r.after ? ' data-res="1"' : '';
      return `<li${cls ? ` class="${cls}"` : ''}${pick}${after}><span class="lbl">${r.label}</span>${r.count ? `<span class="c">${r.count}</span>` : ''}</li>`;
    })
    .join('');
  return `<ul class="rows${two ? ' two' : ''}">${li}</ul>`;
}

const head = (ctx: string) =>
  `<div class="hd"><div class="nrow"><div class="num" data-role="num"></div><span class="unit" data-role="unit"></span></div><div class="ctx">${ctx}</div></div>`;

/** Highlights a compiled statement: keywords in full ink, $params in amber. Text is escaped first. */
function cypherHTML(cy: string): string {
  return esc(cy)
    .replace(/\$p\d+/g, (m) => `<span class="v">${m}</span>`)
    .replace(/\b(MATCH|WHERE|AND|RETURN|AS|ORDER BY|DESC|LIMIT|DISTINCT|count)\b/g, (m) => `<span class="kw">${m}</span>`);
}

function paramsHTML(params: Record<string, unknown>): string {
  return Object.entries(params)
    .map(([k, v]) => `<span class="pk">${k}</span> <span class="v">${esc(showParam(v))}</span>`)
    .join('<span class="sep"> · </span>');
}

function cardHTML(k: number | 'c', fork: string | null, narrow: boolean): string {
  if (k === 0) {
    const top = GRAPH.namesakes.slice(0, 5);
    const rows: CardRow[] = top.map((n) => ({
      label: n.nodeId === MF_NODE ? `${esc(MF_NAME)} · Panama` : `…${esc(n.name.slice(MF_NAME.length))}`,
      count: fmt(n.degree),
      pick: n.nodeId === MF_NODE,
    }));
    const twin = GRAPH.exactNamesakes.find((n) => n.nodeId !== MF_NODE)!;
    const more = GRAPH.namesakeTotal - top.length - 1;
    rows.push({ label: `${more} more namesakes`, count: '…', kind: 'gap' });
    rows.push({ label: `${esc(MF_NAME)} · no country`, count: fmt(twin.degree), kind: 'twin' });
    return (
      head(`<em>Intermediary</em> · name ~ MOSSACK FONSECA · ${GRAPH.namesakeTotal} nodes<br>2 share the exact name: pick by node, not LIMIT 1`) +
      rowsHTML(rows)
    );
  }
  if (k === 1) {
    const [name, country] = WALK.pin;
    return (
      head(
        `<em>${esc(MF_NAME)}</em> · Panama · node ${MF_NODE}<br>${esc(String(name!.key))} matches ${WALK.pickSizes[1]} nodes · ${esc(String(country!.key))} = ${esc(showParam(country!.value))} keeps 1`,
      ) +
      rowsHTML([
        { label: `${WALK.mfEdge.type} → ${WALK.mfEdge.label}`, count: fmt(WALK.mfEdge.edges), pick: true },
        { label: 'INCORPORATED_IN → Jurisdiction', count: 'refused', kind: 'ref' },
        { label: 'no such relationship type · from Intermediary: intermediary_of only', count: '', kind: 'note' },
      ])
    );
  }
  if (k === 2) {
    const j = fork ?? PICKED_JUR;
    const list = narrow ? MF_JUR_TOP.slice(0, 5) : MF_JUR_TOP;
    const restN = MF_JUR.length - list.length;
    const restCount = MF_JUR.slice(list.length).reduce((a, r) => a + r.count, 0);
    const rows: CardRow[] = list.map((r) => ({ label: esc(r.value), count: fmt(r.count), pick: r.value === j }));
    rows.push(
      narrow
        ? { label: `${restN} more values`, count: fmt(restCount), kind: 'gap', wide: true }
        : { label: esc(MF_OTHER.map((r) => r.value).join(' · ')), count: fmt(restCount), kind: 'gap', wide: true },
    );
    rows.push({ label: "'British Virgin Islands'", count: 'refused', kind: 'ref', wide: true });
    rows.push({ label: `a jurisdiction_description · real value '${esc(PICKED_JUR)}' (${fmt(mfIn(PICKED_JUR)!)})`, count: '', kind: 'note', wide: true });
    return head(`<em>${fmt(SIZES[2]!)} Entity</em> · value menu · e1.jurisdiction`) + rowsHTML(rows, !narrow);
  }
  if (k === 3) {
    return (
      head(`<em>${fmt(SIZES[3]!)} Entity</em> · jurisdiction = 'BVI'<br>value menu · e1.status`) +
      rowsHTML(STATUSES.map((r) => ({ label: esc(r.value), count: fmt(r.count), pick: r.value === PICKED_STATUS })))
    );
  }
  if (k === 4) {
    const rows: CardRow[] = WALK.shelfHops.map((h) => ({
      label: `${esc(h.type)} ${h.dir === 'in' ? '←' : '→'} ${esc(h.label)}`,
      count: fmt(h.nodes),
      pick: h.type === 'officer_of' && h.dir === 'in',
    }));
    for (const o of OFFICERS) rows.push({ label: esc(o.name), count: fmt(o.companies), kind: 'res', after: true });
    rows.push({
      label: `${OFFICERS.length} officers on ${fmt(WALK.officerHop.companiesCovered)} of the ${fmt(SIZES[4]!)} · every link '${esc(WALK.links[0]!.value)}'`,
      count: '',
      kind: 'note',
      after: true,
    });
    return head(`<em>${fmt(SIZES[4]!)} Entity</em> · status = 'Shelf company'<br>edge menu · ${WALK.shelfHops.length} ways out`) + rowsHTML(rows);
  }
  // compiled
  const f = fork ? FORKS.find((x) => x.code === fork)! : null;
  const cypher = f ? f.cypher : WALK.cypher;
  const params = f ? f.params : WALK.params;
  const prof = f ? f.profile : WALK.profile;
  const picks = fork ? 3 : 5;
  const res = f
    ? `<b>1 row</b> · count_e1 = ${fmt(f.count)}`
    : `<b>${OFFICERS.length} rows</b> · ${OFFICERS.map((o) => `${esc(o.name)} ${fmt(o.companies)}`).join(' · ')}`;
  return (
    head(`<em>compiled</em> · ${picks} picks → 1 Cypher statement, every value a param`) +
    `<div class="cy">${cypherHTML(cypher)}</div>` +
    `<div class="params">${paramsHTML(params)}</div>` +
    `<div class="ft"><span class="res">${res}</span><span class="prof">PROFILE on the slice · <b>${fmt(prof.dbHits)}</b> db hits · <b>${prof.ms}</b> ms</span></div>`
  );
}

// ---------------------------------------------------------------- the field

export function mountField(els: FieldEls): FieldHandle {
  const { hero, canvas: cv, tag, tip } = els;
  const ctx = cv.getContext('2d')!;
  const RM = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let L: Layout | null = null;
  let DPR = 1;

  // ---- layout
  function computeLayout(): void {
    const W = hero.clientWidth;
    const H = hero.clientHeight;
    const hr = hero.getBoundingClientRect();
    const copyBottom = els.copy.getBoundingClientRect().bottom - hr.top;
    const wide = WIDE.matches;
    let s: number, ox: number, oy: number, pos: Record<string, Pt>, pitch: number, U: number;
    let dock: Layout['dock'];
    if (wide) {
      U = 50;
      pitch = 3.0;
      // Fill the width up to the design's aspect, then keep the bottom band clear of the copy.
      s = Math.min(W / 1440, H / 900, (H - copyBottom - 14) / (900 - DESK_BAND));
      ox = (W - 1440 * s) / 2;
      oy = H - 900 * s;
      pos = DESK;
      const o = DESK.O!;
      const x = ox + (o[0] + 26) * s;
      const y = Math.max(copyBottom + 44, oy + (DESK_BAND + 26) * s);
      dock = { x, y, w: 340, wc: clamp((DESK_FREE_RIGHT - o[0] - 26) * s, 440, CARD_WC), maxBottom: H - 14 };
    } else {
      U = 100;
      pitch = 2.3;
      const fs = els.fieldSlot.getBoundingClientRect();
      const cs = els.cardSlot.getBoundingClientRect();
      s = Math.min(fs.width / MOB_W, fs.height / MOB_H);
      ox = fs.left - hr.left + (fs.width - MOB_W * s) / 2;
      oy = fs.top - hr.top + (fs.height - MOB_H * s) / 2;
      pos = MOB;
      dock = { x: cs.left - hr.left, y: cs.top - hr.top, w: cs.width, wc: cs.width, maxBottom: cs.bottom - hr.top };
    }
    const P = pitch * s;
    const font = wide ? clamp(10 * Math.sqrt(s), 9.5, 11) : 9.5;
    ctx.font = `${font}px "JetBrains Mono", ui-monospace, monospace`;
    const islands: Island[] = JURISDICTIONS.map((j, idx) => {
      const n = Math.max(1, Math.round(j.count / U));
      const local = islandPoints(n, 1000 + idx * 7919);
      const [dx, dy] = pos[j.code]!;
      // Snap the centre to the global lattice so neighbouring islands share one grid.
      const gj = Math.round(dy / (pitch * 0.866));
      const gi = Math.round(dx / pitch - (gj & 1 ? 0.5 : 0));
      const cxD = (gi + (gj & 1 ? 0.5 : 0)) * pitch;
      const cyD = gj * pitch * 0.866;
      let R = 0;
      const pts: Pt[] = local.map(([x, y]) => {
        R = Math.max(R, Math.hypot(x, y));
        return [ox + (cxD + x * pitch) * s, oy + (cyD + y * pitch) * s];
      });
      const cx = ox + cxD * s;
      const cy = oy + cyD * s;
      const Rp = R * P + 1.5 * s;
      return { j, code: j.code, n, pts, cx, cy, R: Rp, mf: mfIn(j.code), lit: [], shelf: [], sprite: null!, x0: 0, y0: 0, w: 0, label: '', lx: 0, ly: 0, lw: 0 };
    });
    // Any width the design space was not drawn for: islands step out of the copy's way (and stay in the hero).
    const copy = copyRects(hr);
    const hits = (x: number, y: number, r: number) => copy.some((b) => circleHitsBox(x, y, r + 10, b));
    if (wide) {
      for (const isl of islands) {
        let dx = 0;
        let dy = 0;
        const dir = isl.cx < W / 2 ? -1 : 1;
        for (let i = 0; i < 80 && hits(isl.cx + dx, isl.cy + dy, isl.R); i++) {
          if (isl.cx + dx + dir * 3 - isl.R >= 4 && isl.cx + dx + dir * 3 + isl.R <= W - 4) dx += dir * 3;
          else if (isl.cy + dy + 3 + isl.R <= H - 8) dy += 3;
          else break;
        }
        if (dx || dy) {
          isl.cx += dx;
          isl.cy += dy;
          isl.pts = isl.pts.map(([x, y]) => [x + dx, y + dy]);
        }
      }
    }
    for (const isl of islands) {
      const j = isl.j;
      const label = j.unknown ? `${j.code} ${j.name} ${fmt(j.count)}` : !wide && isl.n < 60 ? j.code : `${j.code} ${fmt(j.count)}`;
      const lw = ctx.measureText(label).width;
      // Above the island, a little left of centre, clear of its own top dots; below it if that would touch the copy.
      const lx = clamp(isl.cx - Math.min(isl.R * 0.62, lw * 0.5), 6, W - lw - 6);
      let top = isl.cy - isl.R * 0.5;
      let bottom = isl.cy + isl.R * 0.5;
      for (const [x, y] of isl.pts)
        if (x >= lx - 2 && x <= lx + lw + 2) {
          if (y < top) top = y;
          if (y > bottom) bottom = y;
        }
      let ly = top - 6 - 1.2 * s;
      if (copy.some((b) => b.x < lx + lw && lx < b.x + b.w && b.y < ly && ly - font < b.y + b.h)) ly = bottom + font + 6;
      if (wide && LABEL_LEFT.has(j.code)) {
        Object.assign(isl, { label, lx: isl.cx - isl.R - 6 - lw, ly: isl.cy + font * 0.35, lw });
        continue;
      }
      Object.assign(isl, { label, lx, ly, lw });
    }
    const o = pos.O!;
    const origin: Pt = [ox + o[0] * s, oy + o[1] * s];
    const bvi = islands.find((i) => i.code === PICKED_JUR)!;
    islands.forEach((isl, k) => {
      if (!isl.mf) return;
      const nl = Math.max(1, Math.round(isl.mf / U));
      const r = rng(77 + k * 31);
      const idx = isl.pts.map((_, i) => i);
      for (let i = idx.length - 1; i > 0; i--) {
        const j = Math.floor(r() * (i + 1));
        [idx[i], idx[j]] = [idx[j]!, idx[i]!];
      }
      isl.lit = idx.slice(0, nl);
    });
    bvi.shelf = bvi.lit.slice(0, Math.max(3, Math.round(SIZES[4]! / U)));
    const gap = wide ? 24 * s : 14 * s;
    const step = wide ? 44 * s : 24 * s;
    const offs: Pt[] = [-1, 0, 1].map((d) => [bvi.cx + bvi.R + gap, bvi.cy + d * step]);
    const threads: Thread[] = MF_JUR_TOP.map((r, k) => {
      const isl = islands.find((i) => i.code === r.value) ?? null;
      const c = pos[r.value] ?? pos.CYP!;
      const b: Pt = isl ? [isl.cx, isl.cy] : [ox + c[0] * s, oy + c[1] * s];
      const mx = (origin[0] + b[0]) / 2;
      const my = (origin[1] + b[1]) / 2;
      const dx = b[0] - origin[0];
      const dy = b[1] - origin[1];
      const bend = (k % 2 ? 0.16 : -0.16) * (isl ? 1 : 0.6);
      return { code: r.value, count: r.count, isl, a: origin, b, q: [mx - dy * bend, my + dx * bend] };
    });
    els.unit.textContent = `1 dot = ${U} Entity nodes`;
    L = { W, H, s, P, wide, U, islands, origin, threads, bvi, offs, ox, oy, dock, font, sea: null! };
    buildSprites();
    publishLayout();
  }

  function buildSprites(): void {
    if (!L) return;
    DPR = Math.min(2, window.devicePixelRatio || 1);
    cv.width = Math.round(L.W * DPR);
    cv.height = Math.round(L.H * DPR);
    const dot = Math.max(0.62, L.P * 0.25);
    for (const isl of L.islands) {
      const pad = 4;
      const x0 = isl.cx - isl.R - pad;
      const y0 = isl.cy - isl.R - pad;
      const w = (isl.R + pad) * 2;
      const oc = document.createElement('canvas');
      oc.width = Math.ceil(w * DPR);
      oc.height = Math.ceil(w * DPR);
      const o = oc.getContext('2d')!;
      o.scale(DPR, DPR);
      o.fillStyle = isl.j.unknown ? '#b9b2a6' : '#ece4d4';
      for (const [x, y] of isl.pts) {
        o.beginPath();
        o.arc(x - x0, y - y0, isl.j.unknown ? dot * 0.8 : dot, 0, 6.2832);
        o.fill();
      }
      isl.sprite = oc;
      isl.x0 = x0;
      isl.y0 = y0;
      isl.w = w;
    }
    // The sea: a coarse sub-lattice, quiet behind the copy.
    const sea = document.createElement('canvas');
    sea.width = cv.width;
    sea.height = cv.height;
    const o = sea.getContext('2d')!;
    o.scale(DPR, DPR);
    o.fillStyle = '#ece4d4';
    const stepX = L.P * 4;
    const rowH = L.P * 0.866 * 4;
    const cr = els.copy.getBoundingClientRect();
    const hr = hero.getBoundingClientRect();
    const qc = { x: L.W / 2, y: (cr.top + cr.bottom) / 2 - hr.top, rx: cr.width * 0.62, ry: cr.height * 0.66 };
    for (let y = L.oy % rowH; y < L.H; y += rowH) {
      for (let x = L.ox % stepX; x < L.W; x += stepX) {
        let a = 0.09;
        const e = ((x - qc.x) / qc.rx) ** 2 + ((y - qc.y) / qc.ry) ** 2;
        a *= clamp((e - 0.55) / 0.9, 0, 1);
        if (y < 70) a = 0;
        if (a < 0.01) continue;
        o.globalAlpha = a;
        o.fillRect(x - 0.5, y - 0.5, 1, 1);
      }
    }
    L.sea = sea;
  }

  /** Island geometry on the canvas (hero coordinates), for tests and assistive checks. */
  function publishLayout(): void {
    if (!L) return;
    cv.dataset.layout = JSON.stringify(
      L.islands.map((i) => ({
        code: i.code,
        x: Math.round(i.cx),
        y: Math.round(i.cy),
        r: Math.round(i.R),
        label: { x: Math.round(i.lx), y: Math.round(i.ly - L!.font), w: Math.round(i.lw), h: Math.round(L!.font + 2) },
        labelTop: Math.round(i.ly - L!.font),
      })),
    );
    hero.dataset.layout = L.wide ? 'wide' : 'stacked';
  }

  // ---- timeline
  const PH: [string, number][] = [
    ['open', 600],
    ['settle', 450],
    ['dwell', 1050],
    ['pick', 260],
    ['travel', 900],
  ];
  const STEP = PH.reduce((a, p) => a + p[1], 0);
  const INTRO = 700;
  const COLLAPSE = 900;
  const HOLD = 3600;
  const FADE = 700;
  const ORDER: Record<string, number> = { open: 0, settle: 1, dwell: 2, pick: 3, travel: 4 };
  let fork: string | null = null;
  const nSteps = () => (fork ? 3 : 5);
  const total = () => INTRO + nSteps() * STEP + COLLAPSE + HOLD + FADE;
  interface St {
    k: number;
    ph: string;
    p: number;
  }
  function stateAt(t: number): St {
    if (t < INTRO) return { k: -1, ph: 'intro', p: t / INTRO };
    t -= INTRO;
    const N = nSteps();
    if (t < N * STEP) {
      const k = Math.floor(t / STEP);
      let r = t - k * STEP;
      for (const [ph, d] of PH) {
        if (r < d) return { k, ph, p: r / d };
        r -= d;
      }
    }
    t -= N * STEP;
    if (t < COLLAPSE) return { k: N, ph: 'collapse', p: t / COLLAPSE };
    t -= COLLAPSE;
    if (t < HOLD) return { k: N, ph: 'hold', p: t / HOLD };
    t -= HOLD;
    return { k: N, ph: 'fade', p: Math.min(1, t / FADE) };
  }
  const isEnd = (st: St) => st.ph === 'collapse' || st.ph === 'hold' || st.ph === 'fade';
  const picked = (k: number, st: St) => st.k > k || (st.k === k && (ORDER[st.ph] ?? 9) >= 3);
  const travelP = (k: number, st: St) => (st.k > k ? 1 : st.k < k ? 0 : st.ph === 'travel' ? st.p : 0);
  const pickP = (k: number, st: St) => (st.k > k ? 1 : st.k < k ? 0 : st.ph === 'pick' ? st.p : (ORDER[st.ph] ?? 0) > 3 ? 1 : 0);
  const jurOf = () => fork ?? PICKED_JUR;

  // ---- the rolling number
  function rollTo(el: HTMLElement, str: string): void {
    const prev = el.dataset.v;
    if (prev === str) return;
    el.dataset.v = str;
    if (prev === undefined || RM) {
      el.innerHTML = [...str].map((c) => `<span class="d">${c}</span>`).join('');
      return;
    }
    const n = Math.max(prev.length, str.length);
    const a = prev.padStart(n, ' ');
    const b = str.padStart(n, ' ');
    let h = '';
    for (let i = 0; i < n; i++) {
      if (b[i] === ' ') continue;
      if (a[i] === b[i]) h += `<span class="d">${b[i]}</span>`;
      else h += `<span class="d"><i class="o">${a[i] === ' ' ? '' : a[i]}</i><i class="n">${b[i]}</i></span>`;
    }
    el.innerHTML = h;
  }

  const UNITS = ['Intermediary nodes', `Intermediary · node ${MF_NODE}`, 'Entity', 'Entity · BVI', 'Entity · BVI · Shelf company', 'Officer'];
  let cardStep: number | 'c' | null = null;
  let numStr: string | null = null;

  function syncCard(st: St, alphaAll: number): void {
    if (!L) return;
    const k: number | 'c' | null = st.k < 0 ? null : isEnd(st) ? 'c' : st.k;
    if (k === null) {
      tag.style.opacity = '0';
      return;
    }
    const narrow = !L.wide;
    if (cardStep !== k) {
      cardStep = k;
      tag.innerHTML = cardHTML(k, fork, narrow);
      tag.classList.toggle('compiled', k === 'c');
      tag.style.width = `${k === 'c' ? L.dock.wc : L.dock.w}px`;
      const n = tag.querySelector<HTMLElement>('[data-role="num"]');
      if (n && numStr !== null) {
        n.dataset.v = numStr;
        n.innerHTML = [...numStr].map((c) => `<span class="d">${c}</span>`).join('');
      }
      hero.dataset.step = String(k);
    }
    const rows = [...tag.querySelectorAll<HTMLElement>('.rows li')];
    const openP = k === 'c' ? 1 : st.ph === 'open' ? st.p : 1;
    const resIn = k === 4 && travelP(4, st) > 0.15;
    rows.forEach((li, i) => {
      const isRes = li.dataset.res === '1';
      const on = isRes ? resIn : RM || openP * (rows.length + 2) > i;
      li.classList.toggle('in', on);
      if (li.dataset.pick !== undefined && typeof k === 'number') {
        const done = picked(k, st);
        li.classList.toggle('pk', li.dataset.pick === '1' && done);
        li.classList.toggle('dim', li.dataset.pick === '0' && done);
      }
    });
    let done = 0;
    for (let i = 0; i < nSteps(); i++) if (picked(i, st)) done++;
    if (isEnd(st)) done = nSteps();
    let val = SIZES[done]!;
    let unit = UNITS[done]!;
    if (fork && done >= 3) {
      val = mfIn(fork)!;
      unit = `Entity · ${fork}`;
    }
    const s = fmt(val);
    numStr = s;
    const nEl = tag.querySelector<HTMLElement>('[data-role="num"]');
    if (nEl) rollTo(nEl, s);
    const uEl = tag.querySelector<HTMLElement>('[data-role="unit"]');
    if (uEl && uEl.textContent !== unit) uEl.textContent = unit;
    // Docked: same place every step (never over the BVI walk); only the height changes.
    const tw = tag.offsetWidth;
    const th = tag.offsetHeight;
    const x = L.wide ? clamp(L.dock.x, 12, L.W - tw - 12) : L.dock.x;
    const y = L.wide ? clamp(L.dock.y, 12, L.dock.maxBottom - th) : L.dock.y;
    // Wide: the card is placed in the hero. Stacked: it sits at the top of its slot (its containing block).
    tag.style.transform = L.wide ? `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px)` : 'none';
    let a = 1;
    if (st.ph === 'open' && st.k === 0) a = ease(st.p);
    if (st.ph === 'fade') a = 1 - st.p;
    tag.style.opacity = (a * alphaAll).toFixed(3);
    L.tagBox = { x, y, w: tw, h: th };
    if (L.wide) {
      els.asked.style.transform = `translate(${x.toFixed(1)}px, ${(y - els.asked.offsetHeight - 6).toFixed(1)}px)`;
      els.asked.style.opacity = String(alphaAll);
    }
  }

  // ---- curves
  const qpt = (th: Thread, t: number): Pt => {
    const u = 1 - t;
    return [u * u * th.a[0] + 2 * u * t * th.q[0] + t * t * th.b[0], u * u * th.a[1] + 2 * u * t * th.q[1] + t * t * th.b[1]];
  };
  function drawQ(th: Thread, t0: number, t1: number): void {
    const n = 40;
    ctx.beginPath();
    for (let i = 0; i <= n; i++) {
      const [x, y] = qpt(th, t0 + ((t1 - t0) * i) / n);
      if (i) ctx.lineTo(x, y);
      else ctx.moveTo(x, y);
    }
    ctx.stroke();
  }
  function cursorPos(st: St): Pt {
    const tp = travelP(2, st);
    const th = L!.threads.find((t) => t.code === jurOf())!;
    return tp <= 0 ? L!.origin : qpt(th, easeIO(Math.min(1, tp)));
  }

  // ---- frame
  let hover: Island | null = null;
  let t0 = performance.now();
  const tStart = t0;
  let raf = 0;

  function frame(now: number): void {
    if (!L) return;
    const endT = INTRO + nSteps() * STEP + COLLAPSE + 10;
    const t = RM ? endT : (now - t0) % total();
    if (!RM && now - t0 >= total()) {
      t0 = now - t;
      if (fork) {
        fork = null;
        cardStep = null;
      }
    }
    const st = stateAt(t);
    if (hero.dataset.phase !== st.ph) hero.dataset.phase = st.ph;
    const intro = !RM && now - tStart < INTRO ? ease((now - tStart) / INTRO) : 1;
    const fadeA = st.ph === 'fade' ? 1 - st.p : 1;
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.clearRect(0, 0, L.W, L.H);
    ctx.globalAlpha = intro;
    ctx.drawImage(L.sea, 0, 0, L.W, L.H);

    const breathe = RM ? 0 : (now / 30000) * Math.PI * 2;
    const jSel = jurOf();
    const p1 = travelP(1, st);
    const pkJ = pickP(2, st);
    const ending = isEnd(st);
    const colP = st.ph === 'collapse' ? easeIO(st.p) : ending ? 1 : 0;
    for (const isl of L.islands) {
      let a = 0.5 + 0.12 * Math.sin(breathe + (isl.cx / L.W) * Math.PI * 2);
      if (isl.j.unknown) a *= 0.7;
      const sel = isl.code === jSel;
      if (pkJ > 0 && !sel) a *= 1 - 0.5 * pkJ * fadeA;
      if (colP > 0 && !sel) a *= 1 - 0.25 * colP * fadeA;
      if (isl === hover) a = Math.min(1, a + 0.35);
      ctx.globalAlpha = a * intro;
      ctx.drawImage(isl.sprite, isl.x0, isl.y0, isl.w, isl.w);
    }
    ctx.globalAlpha = 1;

    // Labels: code + real count, solid colours (all ≥ 4.5:1 on the ground).
    ctx.font = `${L.font}px "JetBrains Mono", ui-monospace, monospace`;
    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'left';
    for (const isl of L.islands) {
      const sel = isl.code === jSel && pkJ > 0;
      const inWalk = !!isl.mf && p1 > 0;
      ctx.globalAlpha = intro;
      ctx.fillStyle = sel ? LABEL.sel : isl === hover ? LABEL.walk : pkJ > 0.5 ? LABEL.dim : inWalk ? LABEL.walk : LABEL.rest;
      ctx.fillText(isl.label, isl.lx, isl.ly);
    }
    ctx.globalAlpha = 1;

    // The walk: threads from MOSSACK FONSECA & CO. (Panama) to every island it has companies in.
    const o = L.origin;
    const walkA = fadeA * (st.k < 0 ? 0 : 1);
    if (st.k >= 1 || ending) {
      L.threads.forEach((th, i) => {
        const tp = clamp((p1 - i * 0.045) / 0.55, 0, 1);
        if (tp <= 0) return;
        const sel = th.code === jSel;
        let a = sel ? 0.95 : 0.55;
        if (!sel) a *= 1 - 0.72 * pkJ;
        ctx.strokeStyle = `rgba(${C_AMB},${(a * walkA).toFixed(3)})`;
        ctx.lineWidth = sel && pkJ > 0 ? 1.25 : 0.9;
        drawQ(th, 0, ease(tp));
        if (!th.isl && tp >= 1) {
          const [x, y] = th.b;
          ctx.fillStyle = pkJ > 0.5 ? LABEL.dim : LABEL.rest;
          ctx.globalAlpha = walkA;
          ctx.textAlign = 'right';
          ctx.fillText(`${th.code} ${th.count} · not drawn`, x - 7, y + 3);
          ctx.textAlign = 'left';
          ctx.fillStyle = `rgba(${C_INK},${(0.6 * walkA).toFixed(3)})`;
          ctx.beginPath();
          ctx.arc(x, y, 1.6, 0, 6.28);
          ctx.fill();
          ctx.globalAlpha = 1;
        }
        if (th.isl && tp >= 0.98) {
          const isl = th.isl;
          const litA = clamp((tp - 0.98) / 0.02, 0, 1);
          const shelfOnly = sel && !fork ? pickP(3, st) : 0;
          for (const pi of isl.lit) {
            const [x, y] = isl.pts[pi]!;
            let aa = sel ? 1 : 0.8 * (1 - 0.7 * pkJ);
            if (shelfOnly > 0 && !isl.shelf.includes(pi)) aa *= 1 - 0.75 * shelfOnly;
            ctx.fillStyle = `rgba(${C_AMB},${(aa * litA * walkA).toFixed(3)})`;
            ctx.beginPath();
            ctx.arc(x, y, Math.max(1.1, L!.P * 0.36), 0, 6.2832);
            ctx.fill();
          }
        }
      });
    }

    // Officers: three rings beside the BVI island, hairlines to the shelf companies they hold.
    if (!fork) {
      const op = travelP(4, st) || (ending ? 1 : 0);
      if (op > 0) {
        const b = L.bvi;
        const nf = Math.max(1, Math.round(OFFICERS[0]!.companies / L.U));
        OFFICERS.forEach((off, i) => {
          const [x, y] = L!.offs[i]!;
          const a = clamp((op - i * 0.12) / 0.5, 0, 1) * walkA;
          if (a <= 0) return;
          const targets = i === 0 ? b.shelf.slice(0, nf) : [b.shelf[Math.min(b.shelf.length - 1, nf - 1 + i)]!];
          ctx.strokeStyle = `rgba(${C_AMB},${(0.42 * a).toFixed(3)})`;
          ctx.lineWidth = 0.7;
          for (const pi of targets) {
            const [tx, ty] = b.pts[pi]!;
            ctx.beginPath();
            ctx.moveTo(x, y);
            ctx.lineTo(lerp(x, tx, ease(a)), lerp(y, ty, ease(a)));
            ctx.stroke();
          }
          ctx.strokeStyle = `rgba(${C_AMB},${a.toFixed(3)})`;
          ctx.lineWidth = 1.1;
          ctx.beginPath();
          ctx.arc(x, y, L!.wide ? 4.5 : 3.5, 0, 6.2832);
          ctx.stroke();
          ctx.globalAlpha = a;
          ctx.fillStyle = LABEL.walk;
          ctx.fillText(fmt(off.companies), x + 9, y + 3.5);
          ctx.globalAlpha = 1;
        });
      }
    }

    // The origin node.
    if (st.k >= 0 || ending) {
      const a = (st.k === 0 && st.ph === 'open' ? ease(st.p) : 1) * fadeA;
      ctx.fillStyle = `rgba(${C_INK},${a})`;
      ctx.beginPath();
      ctx.arc(o[0], o[1], 2.2, 0, 6.2832);
      ctx.fill();
      ctx.strokeStyle = `rgba(${C_INK},${(0.35 * a).toFixed(3)})`;
      ctx.lineWidth = 0.8;
      ctx.beginPath();
      ctx.arc(o[0], o[1], 7, 0, 6.2832);
      ctx.stroke();
    }

    // The cursor.
    if (st.k >= 0 && !ending) {
      const [cx, cy] = cursorPos(st);
      const pulse = st.ph === 'pick' ? Math.sin(st.p * Math.PI) : 0;
      ctx.strokeStyle = `rgba(${C_AMB},${fadeA})`;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.arc(cx, cy, 6 + 3 * pulse, 0, 6.2832);
      ctx.stroke();
      ctx.fillStyle = `rgba(${C_AMB},${fadeA})`;
      ctx.beginPath();
      ctx.arc(cx, cy, 1.8, 0, 6.2832);
      ctx.fill();
    }

    // The card, and a hairline from the cursor to it.
    syncCard(st, intro);
    const tb = L.tagBox;
    if (tb && st.k >= 0 && !ending) {
      const [cx, cy] = cursorPos(st);
      const tx = clamp(cx, tb.x, tb.x + tb.w);
      const ty = clamp(cy, tb.y, tb.y + tb.h);
      if (Math.hypot(tx - cx, ty - cy) > 10) {
        ctx.strokeStyle = `rgba(${C_INK},${0.35 * fadeA})`;
        ctx.lineWidth = 0.7;
        ctx.setLineDash([2, 3]);
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.lineTo(tx, ty);
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }

    // Collapse: the trail straightens and lands on the compiled statement.
    if (ending && tb) {
      const th = L.threads.find((t) => t.code === jSel)!;
      const y = tb.y - 1;
      const n = 48;
      ctx.strokeStyle = `rgba(${C_AMB},${(0.95 * fadeA).toFixed(3)})`;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      for (let i = 0; i <= n; i++) {
        const [qx, qy] = qpt(th, i / n);
        const x = lerp(qx, lerp(tb.x, tb.x + tb.w, i / n), colP);
        const yy = lerp(qy, y, colP);
        if (i) ctx.lineTo(x, yy);
        else ctx.moveTo(x, yy);
      }
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }

  // ---- hover / tap: the island's real count, in a tooltip above it
  function islandAt(x: number, y: number): Island | null {
    if (!L) return null;
    let best: { isl: Island; d: number } | null = null;
    for (const isl of L.islands) {
      const d = Math.hypot(x - isl.cx, y - isl.cy);
      if (d < Math.max(isl.R + 4, 12) && (!best || d < best.d)) best = { isl, d };
    }
    return best?.isl ?? null;
  }

  function tipHTML(isl: Island): string {
    const j = isl.j;
    const name = j.unknown ? 'no jurisdiction recorded' : esc(j.name);
    const lines = [`<b>${esc(j.code)}</b> · ${name}`, `${fmt(j.count)} Entity nodes`];
    if (j.note) lines.push(`<span>${esc(j.note)}</span>`);
    lines.push(
      isl.mf
        ? `<span class="mf">${esc(MF_NAME)} (Panama): ${fmt(isl.mf)} here${RM ? '' : ' · click to walk'}</span>`
        : `<span>not on ${esc(MF_NAME)} (Panama)’s menu</span>`,
    );
    return lines.join('<br>');
  }

  /**
   * Places the tooltip above the island and its label, centred on the island; flips below, then right, then left
   * when that would leave the visible part of the hero. Never covers the island's label.
   */
  function placeTip(isl: Island): void {
    if (!L) return;
    tip.innerHTML = tipHTML(isl);
    tip.style.opacity = '1';
    tip.dataset.code = isl.code;
    const hr = hero.getBoundingClientRect();
    const vTop = Math.max(0, -hr.top) + 8;
    const vBottom = Math.min(L.H, window.innerHeight - hr.top) - 8;
    const tw = tip.offsetWidth;
    const th = tip.offsetHeight;
    const labelTop = isl.ly - L.font - 2;
    const top = Math.min(labelTop, isl.cy - isl.R) - 8 - th;
    const fitsX = (x: number) => clamp(x, 8, L!.W - tw - 8);
    let x = fitsX(isl.cx - tw / 2);
    let y = top;
    let side = 'above';
    if (top < vTop) {
      y = isl.cy + isl.R + 8;
      side = 'below';
      if (y + th > vBottom) {
        y = clamp(isl.cy - th / 2, vTop, vBottom - th);
        if (isl.cx + isl.R + 10 + tw <= L.W - 8) {
          x = isl.cx + isl.R + 10;
          side = 'right';
        } else {
          x = Math.max(8, isl.cx - isl.R - 10 - tw);
          side = 'left';
        }
      }
    }
    tip.dataset.side = side;
    tip.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px)`;
  }

  function hideTip(): void {
    hover = null;
    tip.style.opacity = '0';
    delete tip.dataset.code;
    hero.style.cursor = '';
  }

  const local = (e: PointerEvent | MouseEvent): Pt => {
    const r = hero.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  };
  const overUi = (e: Event) => !!(e.target as HTMLElement | null)?.closest?.('.copy a, .nav, .tag, .tip, footer');

  function onMove(e: PointerEvent): void {
    if (!L || e.pointerType === 'touch') return;
    const isl = overUi(e) ? null : islandAt(...local(e));
    if (isl === hover) return;
    if (!isl) return hideTip();
    hover = isl;
    placeTip(isl);
    hero.style.cursor = isl.mf && !RM ? 'pointer' : 'default';
    if (RM) frame(performance.now());
  }
  function onDown(e: PointerEvent): void {
    if (!L || e.pointerType !== 'touch') return;
    const isl = overUi(e) ? null : islandAt(...local(e));
    if (!isl) return hideTip();
    hover = isl;
    placeTip(isl);
  }
  function onClick(e: MouseEvent): void {
    if (!L || overUi(e)) return;
    const isl = islandAt(...local(e));
    if (!isl?.mf) return;
    fork = isl.code === PICKED_JUR ? null : isl.code;
    cardStep = null;
    t0 = performance.now() - (INTRO + 2 * STEP);
    if (RM) frame(performance.now());
  }

  // ---- run
  let visible = true;
  const loop = (now: number) => {
    frame(now);
    raf = requestAnimationFrame(loop);
  };
  function start(): void {
    cancelAnimationFrame(raf);
    if (RM) {
      frame(performance.now());
      frame(performance.now());
    } else if (visible && !document.hidden) raf = requestAnimationFrame(loop);
  }
  let rz = 0;
  const onResize = () => {
    clearTimeout(rz);
    rz = window.setTimeout(() => {
      computeLayout();
      cardStep = null;
      if (hover) hideTip();
      start();
    }, 120);
  };
  const onVis = () => (document.hidden ? cancelAnimationFrame(raf) : start());
  const io = new IntersectionObserver((es) => {
    visible = es.some((x) => x.isIntersecting);
    if (visible) start();
    else cancelAnimationFrame(raf);
  });

  let alive = true;
  const go = () => {
    if (!alive) return;
    computeLayout();
    start();
    io.observe(hero);
  };
  (document.fonts?.ready ?? Promise.resolve()).then(go, go);
  hero.addEventListener('pointermove', onMove);
  hero.addEventListener('pointerdown', onDown);
  hero.addEventListener('pointerleave', hideTip);
  hero.addEventListener('click', onClick);
  window.addEventListener('resize', onResize);
  document.addEventListener('visibilitychange', onVis);

  return {
    destroy() {
      alive = false;
      cancelAnimationFrame(raf);
      clearTimeout(rz);
      io.disconnect();
      hero.removeEventListener('pointermove', onMove);
      hero.removeEventListener('pointerdown', onDown);
      hero.removeEventListener('pointerleave', hideTip);
      hero.removeEventListener('click', onClick);
      window.removeEventListener('resize', onResize);
      document.removeEventListener('visibilitychange', onVis);
    },
  };
}
