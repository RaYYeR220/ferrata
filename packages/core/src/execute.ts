import { isValueLimitError, type Engine, type Row } from './engine';

/**
 * Running a read query whose result is over Relate's 256 MB single-value limit. Relate builds a whole result
 * set (and a RETURN-level sort, a DISTINCT set, a grouping table) as one value, so a query that is fine in
 * every other way fails once its rows pass 256 MB. `executeQuery` runs the statement as written and, only when
 * it fails with that limit, reads the same rows in pages. The cursor's answers and the eval's execution of
 * every method's candidate go through it, so all methods get the same fallback.
 */

/** Rows per page (a page that is itself over the limit is read again in quarter pages). */
export const PAGE_ROWS = 50_000;
/** At most this many rows are read in pages (above every whole-node gold answer of the eval: 182,457). */
export const MAX_PAGED_ROWS = 250_000;
/** The whole paging loop stops after this long (decoding 176k whole nodes takes ~52 s on the full store). */
export const PAGING_MS = 180_000;

/**
 * How a result was read when it did not fit one value. `statement`: the page statement (`$__skip`/`$__limit`,
 * or `$__after`/`$__limit` for id order); `order`: 'engine' pages follow the engine's row order of repeated
 * runs, 'id' pages follow the internal node id (`WHERE id(x) > $__after ... ORDER BY id(x)`), which is
 * deterministic; `pageRows`: rows per page in the end (after any quartering).
 */
export interface Paged {
  pages: number;
  pageRows: number;
  order: 'id' | 'engine';
  statement: string;
}

export interface PagingOptions {
  /** Default PAGE_ROWS. */
  pageRows?: number;
  /** Default MAX_PAGED_ROWS. */
  maxRows?: number;
  /** Default PAGING_MS. */
  timeLimitMs?: number;
  /** Run statements with PROFILE (db hits summed over pages). */
  profile?: boolean;
}

type Profile = { dbHits: number; ms: number } | null;

export type Executed =
  | { ok: true; rows: Row[]; columns: string[]; cypher: string; profile: Profile; paged?: Paged }
  | { ok: false; reason: string };

/** A query's final `RETURN` clause, split off its head. */
export interface FinalReturn {
  head: string;
  distinct: boolean;
  items: { expr: string; alias?: string }[];
  orderBy?: string;
  skip?: string;
  limit?: string;
}

/** Same length as `src`, with string literals, quoted names and comments blanked, so keywords and brackets can be found. */
function mask(src: string): string {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    const d = src[i + 1];
    if (c === '/' && (d === '/' || d === '*')) {
      const j = d === '/' ? src.indexOf('\n', i) : src.indexOf('*/', i + 2);
      const end = j < 0 ? src.length : d === '/' ? j : j + 2;
      out += ' '.repeat(end - i);
      i = end;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      let j = i + 1;
      while (j < src.length && src[j] !== c) j += src[j] === '\\' && c !== '`' ? 2 : 1;
      const end = Math.min(src.length, j + 1);
      out += c + ' '.repeat(Math.max(0, end - i - 2)) + (end - i >= 2 ? c : '');
      i = end;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

/** Bracket depth at every position of a masked text. */
function depths(m: string): number[] {
  const out: number[] = [];
  let d = 0;
  for (const c of m) {
    if (c === '(' || c === '[' || c === '{') out.push(d++);
    else if (c === ')' || c === ']' || c === '}') out.push((d = Math.max(0, d - 1)));
    else out.push(d);
  }
  return out;
}

/** Top-level comma-separated parts of `text` (commas inside brackets, strings and quoted names are kept). */
function splitTop(text: string): string[] {
  const m = mask(text);
  const dep = depths(m);
  const out: string[] = [];
  let from = 0;
  for (let i = 0; i <= text.length; i++) {
    if (i < text.length && !(m[i] === ',' && dep[i] === 0)) continue;
    out.push(text.slice(from, i));
    from = i + 1;
  }
  return out;
}

const AGG = /\b(count|collect|sum|avg|min|max|stdev|stdevp|percentilecont|percentiledisc)\s*\(/i;

/**
 * The final RETURN of `cypher` (its items, DISTINCT, ORDER BY, SKIP, LIMIT) and everything before it; null when
 * the query has another shape (UNION, no RETURN, a clause after the RETURN).
 */
export function splitFinalReturn(cypher: string): FinalReturn | null {
  const src = cypher.replace(/[\s;]+$/, '');
  const m = mask(src);
  const dep = depths(m);
  const top = (re: RegExp) => [...m.matchAll(re)].filter((x) => dep[x.index] === 0);
  if (top(/\bUNION\b/gi).length) return null;
  const ret = top(/\bRETURN\b/gi).at(-1);
  if (!ret) return null;
  const start = ret.index + ret[0].length;
  if (top(/\b(WITH|MATCH|UNWIND|CALL|CREATE|MERGE|SET|DELETE|REMOVE|FOREACH|LOAD)\b/gi).some((x) => x.index > start)) return null;
  const at = (re: RegExp) => top(re).find((x) => x.index >= start);
  const found: { kind: 'order' | 'skip' | 'limit'; index: number; length: number }[] = [];
  for (const [kind, re] of [['order', /\bORDER\s+BY\b/gi], ['skip', /\bSKIP\b/gi], ['limit', /\bLIMIT\b/gi]] as const) {
    const x = at(re);
    if (x) found.push({ kind, index: x.index, length: x[0].length });
  }
  found.sort((a, b) => a.index - b.index);
  // A final RETURN's tail comes in this order only: ORDER BY, SKIP, LIMIT.
  const rank = { order: 0, skip: 1, limit: 2 };
  if (found.some((x, i) => i > 0 && rank[x.kind] < rank[found[i - 1]!.kind])) return null;
  const part = (kind: 'order' | 'skip' | 'limit') => {
    const i = found.findIndex((x) => x.kind === kind);
    if (i < 0) return undefined;
    const x = found[i]!;
    return src.slice(x.index + x.length, found[i + 1]?.index ?? src.length).trim();
  };
  const bodyEnd = found[0]?.index ?? src.length;
  let body = src.slice(start, bodyEnd);
  const dm = /^\s*DISTINCT\b/i.exec(m.slice(start, bodyEnd));
  if (dm) body = body.slice(dm[0].length);
  const items: { expr: string; alias?: string }[] = [];
  for (const text of splitTop(body)) {
    const tmask = mask(text);
    const tdep = depths(tmask);
    const as = [...tmask.matchAll(/\s+AS\s+/gi)].filter((x) => tdep[x.index] === 0).at(-1);
    const expr = (as ? text.slice(0, as.index) : text).trim();
    const alias = as ? text.slice(as.index + as[0].length).trim() : undefined;
    if (!expr) return null;
    items.push(alias ? { expr, alias } : { expr });
  }
  return { head: src.slice(0, ret.index).trimEnd(), distinct: !!dm, items, orderBy: part('order'), skip: part('skip'), limit: part('limit') };
}

const quote = (name: string) => '`' + name.replace(/`/g, '``') + '`';
const norm = (s: string) => s.replace(/\s+/g, ' ').trim();

/** A SKIP/LIMIT operand: an integer literal or a parameter holding one (undefined: absent; null: not an integer). */
function operand(text: string | undefined, params: Record<string, unknown>): number | null | undefined {
  if (text === undefined) return undefined;
  const t = text.trim();
  if (/^\d+$/.test(t)) return Number(t);
  const p = /^\$([A-Za-z_][A-Za-z0-9_]*)$/.exec(t);
  const v = p ? params[p[1]!] : undefined;
  if (typeof v === 'bigint') return Number(v);
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null;
}

async function run(engine: Engine, cypher: string, params: Record<string, unknown>, profile: boolean): Promise<{ rows: Row[]; columns: string[]; profile: Profile }> {
  if (profile && engine.profile) {
    const r = await engine.profile(cypher, params);
    return { rows: r.rows, columns: r.rows[0] ? Object.keys(r.rows[0]) : [], profile: { dbHits: r.dbHits, ms: r.ms } };
  }
  const r = await engine.query(cypher, params);
  return { rows: r.rows, columns: r.columns, profile: null };
}

/**
 * Reads pages until `bound` rows or a short page, within the time limit; a page over the value limit is read
 * again in quarter pages. `page(n, rows)` builds the statement for at most n rows after `rows` (null: no way on).
 */
export async function readPages(
  engine: Engine,
  page: (n: number, rows: Row[]) => { cypher: string; params: Record<string, unknown> } | null,
  bound: number,
  o: PagingOptions & { order: 'id' | 'engine'; statement: string },
): Promise<{ ok: true; rows: Row[]; columns: string[]; profile: Profile; paged: Paged } | { ok: false; reason: string }> {
  const maxRows = o.maxRows ?? MAX_PAGED_ROWS;
  const limitMs = o.timeLimitMs ?? PAGING_MS;
  const t0 = performance.now();
  const rows: Row[] = [];
  let columns: string[] = [];
  let size = o.pageRows ?? PAGE_ROWS;
  let pages = 0;
  let dbHits = 0;
  let ms = 0;
  let profiled = false;
  while (rows.length < bound) {
    if (performance.now() - t0 > limitMs) {
      return { ok: false, reason: `reading the result in pages ran past ${Math.round(limitMs / 1000)} s (${rows.length.toLocaleString('en-US')} rows read)` };
    }
    const want = Math.min(size, bound - rows.length);
    const q = page(want, rows);
    if (!q) return { ok: false, reason: 'the result cannot be read in pages (a row has no node id to continue from)' };
    let got: Awaited<ReturnType<typeof run>>;
    try {
      got = await run(engine, q.cypher, q.params, !!o.profile);
    } catch (e) {
      if (!isValueLimitError(e) || size === 1) throw e;
      size = Math.max(1, Math.floor(size / 4));
      continue;
    }
    pages++;
    if (!columns.length) columns = got.columns;
    for (const r of got.rows) rows.push(r);
    if (got.profile) {
      profiled = true;
      dbHits += got.profile.dbHits;
      ms += got.profile.ms;
    }
    if (rows.length > maxRows) return { ok: false, reason: `the result has more than ${maxRows.toLocaleString('en-US')} rows, the most read in pages` };
    if (got.rows.length < want) break;
  }
  return { ok: true, rows, columns, profile: profiled ? { dbHits, ms } : null, paged: { pages, pageRows: size, order: o.order, statement: o.statement } };
}

/**
 * Runs `cypher`; when its result is over the value limit, reads the same rows in pages (`pageQuery`). Other
 * errors, and the value limit on a query `pageQuery` cannot page, are thrown as they came.
 */
export async function executeQuery(engine: Engine, cypher: string, params: Record<string, unknown> = {}, o: PagingOptions = {}): Promise<Executed> {
  let first: unknown;
  try {
    const r = await run(engine, cypher, params, !!o.profile);
    return { ok: true, rows: r.rows, columns: r.columns, cypher, profile: r.profile };
  } catch (e) {
    if (!isValueLimitError(e)) throw e;
    first = e;
  }
  const paged = await pageQuery(engine, cypher, params, o);
  if (paged === null) throw first;
  return paged;
}

/**
 * The same rows as `cypher`, read in pages of its final RETURN: `SKIP $__skip LIMIT $__limit` after it (engine
 * order) or, for an ordered result, the projection, ORDER BY, SKIP and LIMIT moved into a WITH
 * (`WITH ... ORDER BY ... SKIP $__skip LIMIT $__limit RETURN <columns>`): Relate keeps only the top rows of a
 * WITH-level sort, where a RETURN-level sort is one value of every row. The cypher reported for an ordered
 * result is that WITH form (same rows and columns). A plain result (no DISTINCT, no aggregate) is counted first
 * from its head (`RETURN count(*)`, no big value): more than `maxRows` is refused, and pages that return a
 * different number of rows are refused. null when the statement has another shape (UNION, a clause after the
 * final RETURN, a SKIP/LIMIT that is not an integer).
 */
export async function pageQuery(engine: Engine, cypher: string, params: Record<string, unknown> = {}, o: PagingOptions = {}): Promise<Executed | null> {
  const f = splitFinalReturn(cypher);
  if (!f) return null;
  const skip0 = operand(f.skip, params);
  const limit0 = operand(f.limit, params);
  if (skip0 === null || limit0 === null) return null;
  const plain = !f.distinct && !f.items.some((it) => AGG.test(mask(it.expr)));
  const maxRows = o.maxRows ?? MAX_PAGED_ROWS;
  let bound = limit0 ?? Infinity;
  if (plain) {
    const n = await engine.query(`${f.head}\nRETURN count(*) AS __n`, params);
    bound = Math.min(bound, Math.max(0, Number(n.rows[0]?.__n ?? 0) - (skip0 ?? 0)));
    if (bound > maxRows) return { ok: false, reason: `the result has ${bound.toLocaleString('en-US')} rows, more than the ${maxRows.toLocaleString('en-US')} read in pages` };
  }
  const distinct = f.distinct ? 'DISTINCT ' : '';
  let statement: string;
  let whole: string;
  if (f.orderBy) {
    const names = f.items.map((it) => it.alias ?? (it.expr === '*' ? '*' : quote(it.expr)));
    const projection = f.items.map((it, i) => (it.expr === '*' ? '*' : `${it.expr} AS ${names[i]}`)).join(', ');
    // A key written as a projected expression names that column (after an aggregating WITH only columns are in scope).
    const keys = splitTop(f.orderBy).map((k) => {
      const dir = /\s+(ASC|DESC|ASCENDING|DESCENDING)\s*$/i.exec(k);
      const expr = norm(dir ? k.slice(0, dir.index) : k);
      const i = f.items.findIndex((it) => norm(it.expr) === expr);
      return `${i >= 0 ? names[i] : expr}${dir ? ` ${dir[1]!.toUpperCase()}` : ''}`;
    });
    const form = (skip: string, limit: string) => `${f.head}\nWITH ${distinct}${projection}\nORDER BY ${keys.join(', ')}${skip}${limit}\nRETURN ${names.join(', ')}`;
    statement = form('\nSKIP $__skip', '\nLIMIT $__limit');
    whole = form(f.skip !== undefined ? `\nSKIP ${f.skip}` : '', f.limit !== undefined ? `\nLIMIT ${f.limit}` : '');
  } else {
    statement = `${f.head}\nRETURN ${distinct}${f.items.map((it) => (it.alias ? `${it.expr} AS ${it.alias}` : it.expr)).join(', ')}\nSKIP $__skip\nLIMIT $__limit`;
    whole = cypher;
  }
  const r = await readPages(engine, (n, rows) => ({ cypher: statement, params: { ...params, __skip: (skip0 ?? 0) + rows.length, __limit: n } }), bound, {
    ...o,
    order: 'engine',
    statement,
  });
  if (!r.ok) return r;
  if (plain && r.rows.length !== bound) {
    return { ok: false, reason: `the pages returned ${r.rows.length.toLocaleString('en-US')} rows where the query counts ${bound.toLocaleString('en-US')}` };
  }
  return { ok: true, rows: r.rows, columns: r.columns, cypher: whole, profile: r.profile, paged: r.paged };
}
