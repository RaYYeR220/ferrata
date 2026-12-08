// A walk in the workbench: one core Cursor, plus what the page shows about it (the frames a breadcrumb can
// return to, every step taken with its outcome, the refusal standing in place, the last answer).
// Every step goes through the cursor. The one read the page adds is the value count for keys past the menu's
// facet budget ("other keys here"), built from core's own frontier scope.
import {
  compile,
  Cursor,
  frontierScope,
  ident,
  lastVar,
  propOf,
  SAMPLE_ABOVE,
  scanHint,
  type AnswerResult,
  type AnswerSpec,
  type Catalog,
  type ConnectResult,
  type Engine,
  type FindHit,
  type FindResult,
  type Menu,
  type Pattern,
  type PropFacet,
  type Refusal,
  type Scalar,
  type StepResult,
  type WalkRecord,
} from '@ferrata/core';
import type { RemoteNameIndex } from './names';
import { n0, showValue } from './format';

export interface WalkContext {
  engine: Engine;
  catalog: Catalog;
  remote: RemoteNameIndex | null;
}

/** One accepted step the walk can go back to. */
export interface Frame {
  op: string;
  text: string;
  pattern: Pattern;
  menu: Menu;
  /** Value counts for the label's enum keys the menu has no room for (its facets are the 12 best-filled store-wide). */
  extra?: PropFacet[];
}

/** Every step, accepted or refused, as the walk ledger lists it. */
export interface LogItem {
  i: number;
  op: string;
  text: string;
  ok: boolean;
  refusal?: Refusal;
  size: number | null;
  capped: boolean;
  ms: number;
}

/** The last refused step, shown in place until the walk moves on. */
export interface Attempt {
  op: string;
  args: Record<string, unknown>;
  text: string;
  refusal: Refusal;
}

type Outcome = StepResult | FindResult | ConnectResult | { ok: true; result: AnswerResult } | { ok: false; refusal: Refusal };

/** Keys that tell namesakes apart, most telling first. */
const PIN_KEYS = ['countries', 'jurisdiction_description', 'jurisdiction', 'country_codes', 'status', 'incorporation_date', 'sourceID'];

const arrow = (dir: unknown) => (dir === 'in' ? '←' : '→');

/** A step as a walker reads it: "jurisdiction = 'BVI'", "→ intermediary_of → Entity". */
export function describeStep(op: string, args: unknown): string {
  const a = (args ?? {}) as Record<string, unknown>;
  switch (op) {
    case 'find':
      return `find ${showValue(a.text)}${a.label ? ` in ${String(a.label)}` : ''}`;
    case 'start':
      return `start ${String(a.label)}`;
    case 'focus':
      return `focus node ${String(a.nodeId)}`;
    case 'filter':
    case 'filterRel': {
      const v = a.op === 'IS NULL' || a.op === 'IS NOT NULL' ? '' : ` ${showValue(a.value)}`;
      return `${op === 'filterRel' ? 'edge ' : ''}${String(a.key)} ${String(a.op)}${v}`;
    }
    case 'hop':
      return `${arrow(a.dir)} ${String(a.type)} ${arrow(a.dir)} ${a.label ? String(a.label) : ''}`.trim();
    case 'back':
      return 'back';
    case 'look':
      return 'look';
    case 'connect':
      return `connect ${String(a.fromNodeId)} ↔ ${String(a.toNodeId)}`;
    case 'answer':
      return 'answer';
    default:
      return op;
  }
}

/** The count of the walk's last variable: the default answer, and what the live Cypher panel shows. */
export function countSpec(p: Pattern): AnswerSpec {
  return { return: [{ v: lastVar(p).v, agg: 'count' }] };
}

export type Shape = 'count' | 'rows' | 'group';

/** The name-like key of a label: name, else address. */
export function nameKey(cat: Catalog, label: string): string | null {
  if (propOf(cat, 'node', label, 'name')) return 'name';
  if (propOf(cat, 'node', label, 'address')) return 'address';
  return null;
}

/** The answer a shape asks for, over this walk. `group` needs a node before the last (a hop). */
export function specFor(shape: Shape, p: Pattern, cat: Catalog): AnswerSpec {
  const last = lastVar(p);
  const nk = nameKey(cat, last.label);
  if (shape === 'rows') {
    return { return: [{ v: last.v, key: 'node_id' }, ...(nk ? [{ v: last.v, key: nk }] : [])], limit: 50 };
  }
  if (shape === 'group' && p.hops.length) {
    const prev = p.hops.length > 1 ? p.hops[p.hops.length - 2]!.target : p.anchor;
    return {
      return: [
        { v: last.v, key: nk ?? 'node_id' },
        { v: prev.v, agg: 'count', distinct: true },
      ],
      orderBy: [{ item: 1, desc: true }, { item: 0 }],
      limit: 50,
    };
  }
  return countSpec(p);
}

/** Extra keys counted per step, and values kept per key. */
const EXTRA_KEYS = 12;
const EXTRA_TOP = 8;

const samePattern = (a: Pattern | null | undefined, b: Pattern | null | undefined) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

export class WalkSession {
  readonly cursor: Cursor;
  frames: Frame[] = [];
  log: LogItem[] = [];
  refused: Attempt | null = null;
  refusedCount = 0;
  hits: FindResult | null = null;
  paths: ConnectResult | null = null;
  answer: AnswerResult | null = null;
  /** The op of the latest step, accepted or not. */
  lastOp: string | null = null;
  readonly startedAt = performance.now();

  constructor(
    readonly ctx: WalkContext,
    readonly goal = '',
  ) {
    this.cursor = new Cursor(ctx.engine, ctx.catalog, {
      goal,
      // A person reads the whole menu; agents get the 6,000-character one.
      samples: 8,
      maxMenuChars: 50_000,
      ...(ctx.remote ? { names: ctx.remote.asNameIndex() } : {}),
    });
  }

  get menu(): Menu | null {
    return this.frames.at(-1)?.menu ?? null;
  }

  get pattern(): Pattern | null {
    return this.frames.at(-1)?.pattern ?? null;
  }

  /** The live query: the walk compiled with `spec` (default: the count of where it stands). */
  compiled(spec?: AnswerSpec): { cypher: string; params: Record<string, unknown> } | null {
    const p = this.pattern;
    if (!p) return null;
    try {
      return compile(p, spec ?? countSpec(p));
    } catch {
      return compile(p, countSpec(p));
    }
  }

  async find(text: string, label?: string, limit = 10): Promise<FindResult> {
    const remote = this.ctx.remote;
    // Only when the cursor will search (it refuses bad text or labels itself). A failed name search throws here:
    // the empty cache it would leave reads as "no node has these words", which would be false.
    const searches =
      typeof text === 'string' &&
      text.trim() !== '' &&
      text.length <= 500 &&
      (label == null || this.ctx.catalog.labels.some((l) => l.name === label));
    if (remote && searches) await remote.prefetch(text, label, Math.min(200, limit * 2));
    const r = await this.cursor.find(text, label, limit);
    if (r.ok && remote && r.namesakeTotal !== undefined) {
      const total = remote.namesakeTotal(text, label);
      if (total && total > r.namesakeTotal) {
        r.note = r.note?.replace(n0(r.namesakeTotal), n0(total));
        r.namesakeTotal = total;
      }
    }
    this.hits = r;
    this.after('find', { text, label, limit }, r);
    return r;
  }

  /** Runs one recorded or clicked step through the cursor. */
  async step(op: string, raw: unknown): Promise<Outcome> {
    const a = (raw ?? {}) as Record<string, any>;
    const c = this.cursor;
    let r: Outcome;
    switch (op) {
      case 'find':
        return this.find(a.text, a.label ?? undefined, typeof a.limit === 'number' ? a.limit : 10);
      case 'start':
        r = await c.start(a.label);
        break;
      case 'focus':
        r = await c.focus(a.nodeId);
        break;
      case 'look':
        r = await c.look();
        break;
      case 'filter':
      case 'filterRel': {
        const remote = this.ctx.remote;
        const p = this.pattern;
        // A name or address value: the refusal's suggestions come from the server's name index.
        if (remote && op === 'filter' && p && (a.key === 'name' || a.key === 'address') && typeof a.value === 'string') {
          await remote.prefetch(a.value, lastVar(p).label, 50).catch(() => undefined);
        }
        r = op === 'filter' ? await c.filter(a.key, a.op, a.value) : await c.filterRel(a.key, a.op, a.value);
        break;
      }
      case 'hop':
        r = await c.hop(a.type, a.dir, a.label ?? undefined);
        break;
      case 'back':
        r = await c.back();
        break;
      case 'connect':
        r = await c.connect(a.fromNodeId, a.toNodeId, a.opts);
        this.paths = r as ConnectResult;
        break;
      case 'answer':
        r = await c.answer(raw as AnswerSpec);
        if (r.ok) this.answer = r.result;
        break;
      default:
        r = { ok: false, refusal: { code: 'bad_args', message: `the workbench does not replay '${op}' steps`, suggestions: [] } };
    }
    this.after(op, a, r);
    const f = this.frames.at(-1);
    if (r.ok && f && !f.extra) await this.countExtra(f).catch(() => undefined);
    return r;
  }

  /**
   * The menu's facets are the label's best-filled keys store-wide; a frontier often lives on others (status is on
   * 6% of the slice's Entities, on every Mossack Fonseca one). One read counts the remaining enum keys' values over
   * the frontier, or over its first SAMPLE_ABOVE nodes when larger, through core's frontier scope (catalog keys only).
   */
  private async countExtra(f: Frame): Promise<void> {
    const cat = this.ctx.catalog;
    const at = lastVar(f.pattern);
    const shown = new Set(f.menu.props.map((x) => x.key));
    const keys = cat.props
      .filter((k) => k.ownerKind === 'node' && k.owner === at.label && (k.kind === 'enum' || k.kind === 'bool') && !shown.has(k.key))
      .sort((a, b) => b.fill - a.fill || a.key.localeCompare(b.key))
      .slice(0, EXTRA_KEYS);
    f.extra = [];
    if (!keys.length || f.menu.at.size === 0) return;
    const { text, params } = frontierScope(f.pattern, at.v, undefined, SAMPLE_ABOVE, scanHint(cat, f.pattern, SAMPLE_ABOVE));
    const r = await this.ctx.engine.query(
      `${text}
WITH count(*) AS n, [${keys.map((k) => `collect(x.${ident(k.key)})`).join(', ')}] AS gs
` +
        `UNWIND range(0, size(gs) - 1) AS gi
UNWIND gs[gi] AS v
RETURN n, gi, v, count(*) AS c`,
      params,
    );
    const n = Number(r.rows[0]?.n ?? 0);
    const sampled = n >= SAMPLE_ABOVE && (f.menu.at.size > n || !!f.menu.at.sizeCapped);
    f.extra = keys
      .map((k, i) => {
        const vals = r.rows.filter((x) => Number(x.gi) === i).map((x) => ({ value: x.v as Scalar, count: Number(x.c) }));
        const filled = vals.reduce((t, x) => t + x.count, 0);
        const top = vals.sort((a, b) => b.count - a.count || String(a.value).localeCompare(String(b.value))).slice(0, EXTRA_TOP);
        return { key: k.key, kind: k.kind, fill: n ? Math.round((filled / n) * 100) / 100 : 0, top, ...(sampled ? { approx: true as const } : {}) };
      })
      .filter((x) => x.top.length > 0)
      .sort((a, b) => b.fill - a.fill || a.key.localeCompare(b.key));
  }

  /** Bookkeeping after any step: frames mirror the cursor's history, refusals stand until the walk moves. */
  private after(op: string, args: Record<string, unknown>, r: Outcome): void {
    this.lastOp = op;
    const st = this.cursor.state();
    const rec = st.steps.at(-1);
    this.log.push({
      i: this.log.length,
      op,
      text: describeStep(op, args),
      ok: r.ok,
      ...(r.ok ? {} : { refusal: r.refusal }),
      size: st.frontier,
      capped: !!st.frontierCapped,
      ms: rec?.ms ?? 0,
    });
    if (!r.ok) {
      this.refused = { op, args, text: describeStep(op, args), refusal: r.refusal };
      this.refusedCount++;
      return;
    }
    if (op === 'find' || op === 'connect' || op === 'answer') return;
    this.refused = null;
    const menu = (r as StepResult & { ok: true }).menu;
    if (!st.pattern) return;
    if (op === 'start') this.frames = [];
    if (op === 'back') {
      this.frames.pop();
      if (!samePattern(this.pattern, st.pattern)) this.frames = [{ op, text: describeStep(op, args), pattern: st.pattern, menu }];
      return;
    }
    const last = this.frames.at(-1);
    if (last && samePattern(last.pattern, st.pattern)) last.menu = menu;
    else this.frames.push({ op, text: describeStep(op, args), pattern: st.pattern, menu });
    if (op !== 'look') this.answer = null;
  }

  /**
   * Starts a walk on a found node. A name filter first, so the query stays readable and runs anywhere; namesakes
   * are then told apart by a real value only the picked one holds here (e.g. countries = 'Panama'), and only when
   * nothing does, by its node id.
   */
  async pick(hit: FindHit): Promise<Outcome> {
    const nk = nameKey(this.ctx.catalog, hit.label);
    let r = await this.step('start', { label: hit.label });
    if (!r.ok) return r;
    if (nk && hit.name) {
      r = await this.step('filter', { key: nk, op: '=', value: hit.name });
      if (r.ok && 'menu' in r && r.menu.at.size === 1) return r;
      if (r.ok && 'menu' in r) {
        const menu = r.menu;
        for (const k of PIN_KEYS) {
          const v = hit.props[k];
          if (v === undefined) continue;
          const facet = menu.props.find((f) => f.key === k);
          const t = facet?.top?.find((x) => x.value === v);
          if (!facet || facet.approx || !t || t.count !== 1) continue;
          const pinned = await this.step('filter', { key: k, op: '=', value: v });
          if (pinned.ok && 'menu' in pinned && pinned.menu.at.size === 1) return pinned;
          break;
        }
      }
    }
    return this.step('focus', { nodeId: hit.nodeId });
  }

  /** Back to frame `index` (a breadcrumb click). */
  async backTo(index: number): Promise<void> {
    while (this.frames.length - 1 > index) {
      const r = await this.step('back', {});
      if (!r.ok) break;
    }
  }

  /** "MOSSACK FONSECA & CO. · countries = 'Panama' → intermediary_of → Entity · jurisdiction = 'BVI'" */
  describe(): string {
    return this.frames
      .map((f) => (f.op === 'start' ? lastVar(f.pattern).label : f.text))
      .join(' · ')
      .slice(0, 300);
  }

  /** The walk as the ledger records it (`ferrata ui --record`). */
  record(): Omit<WalkRecord, 'method'> & { method: 'human' } {
    const st = this.cursor.state();
    const a = this.answer;
    return {
      goal: this.goal.trim() || this.describe() || 'a walk in the workbench',
      method: 'human',
      steps: st.steps,
      pattern: st.pattern,
      outcome: a ? 'answered' : 'gave_up',
      ...(a ? { cypher: a.cypher, params: a.params } : {}),
      ms: Math.round(performance.now() - this.startedAt),
    };
  }
}
