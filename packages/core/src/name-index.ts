import type { Engine } from './engine';

/**
 * In-process token index over every node name (Address: its address), for `find()`.
 *
 * Relate 1.5.0's fulltext index answers each query by a full scan (17-28 s on the 2M-node store), so name
 * resolution runs here instead: exact-name namesakes first, then nodes holding all the query's words.
 * Pure TypeScript (typed arrays, no node: imports), so it runs in the browser too.
 */

const NO_SPACE_SCRIPTS = '\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}';
const TOKEN = new RegExp(`[${NO_SPACE_SCRIPTS}]|(?:(?![${NO_SPACE_SCRIPTS}])[\\p{L}\\p{N}\\p{M}])+`, 'gu');

const NO_SPACE = new RegExp(`[${NO_SPACE_SCRIPTS}]`, 'u');
const RUN = /[\p{L}\p{N}\p{M}]+/gu;

/** Lower-case runs of letters and digits (CJK one character each), in order, with repeats. */
export function nameTokens(text: string): string[] {
  const lower = text.toLowerCase();
  // Most names have no CJK: one simple pass is ~3x faster than the CJK-aware one.
  return (NO_SPACE.test(lower) ? lower.match(TOKEN) : lower.match(RUN)) ?? [];
}

const uniq = (xs: string[]) => [...new Set(xs)];

export interface NameMatch {
  nodeId: number;
  label: string;
  name: string;
  /** Exact: equal to the query text. Ranked: share of the name's words that the query covers (0..1], or matched words when no name holds them all. */
  score: number;
}

export interface NameSearch {
  /** Every node whose name equals the text, whatever the limit. */
  exact: NameMatch[];
  /** Best other candidates, best first, at most `candidates` of them. */
  ranked: NameMatch[];
}

/** Sorted-list intersection, smallest list first, with binary search into the others. */
function intersect(lists: Int32Array[]): number[] {
  const order = [...lists].sort((a, b) => a.length - b.length);
  const [first, ...rest] = order;
  const out: number[] = [];
  if (!first) return out;
  const has = (list: Int32Array, x: number) => {
    let lo = 0;
    let hi = list.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const v = list[mid]!;
      if (v === x) return true;
      if (v < x) lo = mid + 1;
      else hi = mid - 1;
    }
    return false;
  };
  for (const x of first) if (rest.every((l) => has(l, x))) out.push(x);
  return out;
}

/** One bucket of `node_id \u0001 name \u0002` records: per-cell transfer costs ~6 us, so names travel ~100 per cell. */
const BUCKET = 100;
const ID_SEP = '\u0001';
const REC_SEP = '\u0002';

export class NameIndex {
  /** Wall time of `build()` (0 for `fromEntries`), and the part spent fetching names. */
  buildMs = 0;
  fetchMs = 0;

  private constructor(
    readonly labels: string[],
    private readonly labelOf: Uint8Array,
    private readonly ids: Float64Array,
    private readonly names: string[],
    /** Distinct tokens per name, capped at 255. */
    private readonly width: Uint8Array,
    private readonly dict: Map<string, number>,
    private readonly offsets: Int32Array,
    private readonly postings: Int32Array,
  ) {}

  get size(): number {
    return this.names.length;
  }

  get tokens(): number {
    return this.dict.size;
  }

  /** Rough heap footprint of the index, for reporting. */
  approxBytes(): number {
    let chars = 0;
    for (const n of this.names) chars += n.length;
    let tokenChars = 0;
    for (const t of this.dict.keys()) tokenChars += t.length;
    return chars * 2 + this.size * (8 + 1 + 1 + 16) + tokenChars * 2 + this.dict.size * 40 + this.offsets.byteLength + this.postings.byteLength;
  }

  static fromEntries(entries: Iterable<{ nodeId: number; label: string; name: string }>): NameIndex {
    const labels: string[] = [];
    const labelIdx: number[] = [];
    const ids: number[] = [];
    const names: string[] = [];
    const dict = new Map<string, number>();
    const counts: number[] = [];
    const entryTokens: number[] = [];
    const entryEnd: number[] = [];
    for (const { nodeId, label, name } of entries) {
      let li = labels.indexOf(label);
      if (li < 0) {
        if (labels.length >= 255) throw new Error('NameIndex supports at most 255 labels');
        li = labels.push(label) - 1;
      }
      labelIdx.push(li);
      ids.push(nodeId);
      names.push(name);
      for (const t of uniq(nameTokens(name))) {
        let tid = dict.get(t);
        if (tid === undefined) {
          tid = dict.size;
          dict.set(t, tid);
          counts.push(0);
        }
        counts[tid]!++;
        entryTokens.push(tid);
      }
      entryEnd.push(entryTokens.length);
    }
    // Compressed postings: offsets[tid]..offsets[tid+1] in `postings`, entries ascending.
    const offsets = new Int32Array(dict.size + 1);
    for (let t = 0; t < dict.size; t++) offsets[t + 1] = offsets[t]! + counts[t]!;
    const fill = offsets.slice(0, dict.size);
    const postings = new Int32Array(entryTokens.length);
    const width = new Uint8Array(names.length);
    let k = 0;
    for (let e = 0; e < names.length; e++) {
      const end = entryEnd[e]!;
      width[e] = Math.min(255, end - k);
      for (; k < end; k++) postings[fill[entryTokens[k]!]!++] = e;
    }
    return new NameIndex(labels, Uint8Array.from(labelIdx), Float64Array.from(ids), names, width, dict, offsets, postings);
  }

  /**
   * One scan per label, names packed ~100 to a cell (the engine's per-cell transfer dominates).
   * ~11 s and a few hundred MB for the 2M-node store; once per process.
   */
  static async build(engine: Engine, labels: string[]): Promise<NameIndex> {
    const t0 = performance.now();
    const q = (l: string) => '`' + l.replace(/`/g, '``') + '`';
    const entries: { nodeId: number; label: string; name: string }[] = [];
    for (const label of labels) {
      const r = await engine.query(
        `MATCH (n:${q(label)}) WHERE n.node_id IS NOT NULL\n` +
          `WITH n, coalesce(n.name, n.address) AS s WHERE s IS NOT NULL\n` +
          `WITH toInteger(n.node_id / ${BUCKET}) AS b, collect(toString(n.node_id) + '\\u0001' + toString(s)) AS xs\n` +
          `RETURN reduce(acc = '', x IN xs | acc + x + '\\u0002') AS chunk`,
      );
      for (const row of r.rows) {
        for (const rec of String(row.chunk ?? '').split(REC_SEP)) {
          const i = rec.indexOf(ID_SEP);
          if (i <= 0) continue;
          const nodeId = Number(rec.slice(0, i));
          if (Number.isFinite(nodeId)) entries.push({ nodeId, label, name: rec.slice(i + 1) });
        }
      }
    }
    const fetched = performance.now();
    const index = NameIndex.fromEntries(entries);
    index.buildMs = performance.now() - t0;
    index.fetchMs = fetched - t0;
    return index;
  }

  private list(token: string): Int32Array {
    const t = this.dict.get(token);
    return t === undefined ? new Int32Array(0) : this.postings.subarray(this.offsets[t]!, this.offsets[t + 1]!);
  }

  private match(e: number, score: number): NameMatch {
    return { nodeId: this.ids[e]!, label: this.labels[this.labelOf[e]!]!, name: this.names[e]!, score };
  }

  /**
   * Exact-name namesakes (all of them), then names holding every query word ranked by how much of the
   * name the query covers (shorter, closer names first); when no name holds every word, names ranked by
   * how many query words they hold. A node under two labels is reported once, under its first label.
   */
  search(text: string, opts: { label?: string; candidates: number }): NameSearch {
    const want = text.trim();
    const li = opts.label === undefined ? -1 : this.labels.indexOf(opts.label);
    if (opts.label !== undefined && li < 0) return { exact: [], ranked: [] };
    const inLabel = (e: number) => li < 0 || this.labelOf[e] === li;
    const seen = new Set<number>();
    const keep = (e: number) => {
      if (!inLabel(e) || seen.has(this.ids[e]!)) return false;
      seen.add(this.ids[e]!);
      return true;
    };
    const terms = uniq(nameTokens(want));
    if (!terms.length) {
      const exact: NameMatch[] = [];
      for (let e = 0; e < this.names.length; e++) if (this.names[e] === want && keep(e)) exact.push(this.match(e, 1));
      return { exact, ranked: [] };
    }
    const lists = terms.map((t) => this.list(t));
    const all = lists.every((l) => l.length) ? intersect(lists) : [];
    const exact = all.filter((e) => this.names[e] === want && keep(e)).map((e) => this.match(e, 1));
    const byScore = (cands: { e: number; s: number }[]) => {
      cands.sort((a, b) => b.s - a.s || this.names[a.e]!.length - this.names[b.e]!.length || a.e - b.e);
      const out: NameMatch[] = [];
      for (const c of cands) {
        if (out.length >= opts.candidates) break;
        if (keep(c.e)) out.push(this.match(c.e, c.s));
      }
      return out;
    };
    if (all.length) {
      const cands = all.filter((e) => this.names[e] !== want).map((e) => ({ e, s: Math.min(1, terms.length / Math.max(1, this.width[e]!)) }));
      return { exact, ranked: byScore(cands) };
    }
    if (terms.length < 2) return { exact, ranked: [] };
    // No name holds every word: count matched words per name, keep the best-matching tiers.
    const hits = new Map<number, number>();
    for (const l of lists) for (const e of l) hits.set(e, (hits.get(e) ?? 0) + 1);
    const cands: { e: number; s: number }[] = [];
    for (const [e, n] of hits) cands.push({ e, s: n + Math.min(1, n / Math.max(1, this.width[e]!)) / 2 });
    return { exact, ranked: byScore(cands) };
  }
}

/** One index per engine (per opened store) in this process; built on first use. */
const shared = new WeakMap<Engine, { promise: Promise<NameIndex>; ready?: NameIndex }>();

export function nameIndexFor(engine: Engine, labels: string[]): { promise: Promise<NameIndex>; ready?: NameIndex } {
  let slot = shared.get(engine);
  if (!slot) {
    const s: { promise: Promise<NameIndex>; ready?: NameIndex } = { promise: NameIndex.build(engine, labels) };
    s.promise.then(
      (ix) => (s.ready = ix),
      () => shared.delete(engine), // a failed build can be retried
    );
    shared.set(engine, (slot = s));
  }
  return slot;
}

/** The index for this engine if its build has finished; never starts one. */
export function readyNameIndex(engine: Engine): NameIndex | undefined {
  return shared.get(engine)?.ready;
}
