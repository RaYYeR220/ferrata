import type { Engine } from './engine';
import { propOf, type Catalog } from './catalog';

export interface Violation {
  kind: 'label' | 'rel_type' | 'direction' | 'prop_key' | 'value' | 'syntax';
  token: string;
  detail: string;
}

/**
 * Static schema-grounding check: does this Cypher only use labels, relationship types (with the right
 * direction), property keys and enum literals that exist in the catalog?
 *
 * It is a tokenizer-level scan, not a parser, and it is deliberately one-sided: anything it cannot
 * resolve (variables of unknown label, `WITH x AS y` rebinds, undirected patterns, variable-length
 * relationships, incomplete enum lists) is skipped, never reported. Comments and string contents are
 * never scanned for labels. Parameters (`$x`) are never values.
 *
 * Enum values: the catalog keeps only the top-K values of a key (25 by default) although an enum may
 * have up to 300 distinct values. `checkGrounding` therefore reports a `value` violation only when the
 * key's list is complete (`top.length === distinct`). For longer enums use `checkGroundingVerified`,
 * which confirms the remaining literals with one cheap `LIMIT 1` existence query each.
 */
export function checkGrounding(
  cypher: string,
  catalog: Catalog,
  opts: { checkValues?: boolean } = {},
): { ok: boolean; violations: Violation[] } {
  const { violations } = analyze(cypher, catalog, opts.checkValues ?? true);
  return { ok: violations.length === 0, violations };
}

/** Like `checkGrounding`, but literals the catalog cannot settle (incomplete enum lists) are looked up in the store. */
export async function checkGroundingVerified(
  cypher: string,
  catalog: Catalog,
  engine: Engine,
  opts: { checkValues?: boolean } = {},
): Promise<{ ok: boolean; violations: Violation[] }> {
  const { violations, pending } = analyze(cypher, catalog, opts.checkValues ?? true);
  const seen = new Set<string>();
  for (const p of pending) {
    const id = JSON.stringify([p.kind, p.owners, p.key, p.literal]);
    if (seen.has(id)) continue;
    seen.add(id);
    let found = false;
    let failed = false;
    for (const owner of p.owners) {
      const q =
        p.kind === 'node'
          ? `MATCH (n:${bt(owner)}) WHERE n.${bt(p.key)} = $v RETURN 1 AS ok LIMIT 1`
          : `MATCH ()-[r:${bt(owner)}]->() WHERE r.${bt(p.key)} = $v RETURN 1 AS ok LIMIT 1`;
      try {
        if ((await engine.query(q, { v: p.literal })).rows.length > 0) {
          found = true;
          break;
        }
      } catch {
        failed = true; // cannot verify: not a violation
      }
    }
    if (!found && !failed) violations.push(p.violation);
  }
  return { ok: violations.length === 0, violations };
}

const bt = (id: string) => '`' + id.replace(/`/g, '``') + '`';

// ---------------------------------------------------------------- tokenizer

interface Tok {
  k: 'word' | 'str' | 'num' | 'param' | 'p';
  v: string;
  quoted?: boolean;
}

const WORD_START = /[\p{L}_]/u;
const WORD_PART = /[\p{L}\p{N}_]/u;

function tokenize(src: string): { toks: Tok[]; errors: string[] } {
  const toks: Tok[] = [];
  const errors: string[] = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i]!;
    if (/\s/.test(c)) {
      i++;
    } else if (c === '/' && src[i + 1] === '/') {
      while (i < n && src[i] !== '\n') i++;
    } else if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      if (end < 0) {
        errors.push('unterminated block comment');
        i = n;
      } else i = end + 2;
    } else if (c === "'" || c === '"') {
      let j = i + 1;
      let s = '';
      let closed = false;
      while (j < n) {
        if (src[j] === '\\' && j + 1 < n) {
          s += src[j + 1];
          j += 2;
        } else if (src[j] === c) {
          closed = true;
          j++;
          break;
        } else s += src[j++];
      }
      if (!closed) errors.push('unterminated string literal');
      toks.push({ k: 'str', v: s });
      i = j;
    } else if (c === '`') {
      let j = i + 1;
      let s = '';
      let closed = false;
      while (j < n) {
        if (src[j] === '`') {
          if (src[j + 1] === '`') {
            s += '`';
            j += 2;
          } else {
            closed = true;
            j++;
            break;
          }
        } else s += src[j++];
      }
      if (!closed) errors.push('unterminated backtick identifier');
      toks.push({ k: 'word', v: s, quoted: true });
      i = j;
    } else if (c === '$') {
      let j = i + 1;
      if (src[j] === '`') {
        const end = src.indexOf('`', j + 1);
        j = end < 0 ? n : end + 1;
      } else while (j < n && WORD_PART.test(src[j]!)) j++;
      toks.push({ k: 'param', v: src.slice(i, j) });
      i = j;
    } else if (/[0-9]/.test(c)) {
      let j = i + 1;
      while (j < n && (/[0-9A-Za-z_]/.test(src[j]!) || (src[j] === '.' && /[0-9]/.test(src[j + 1] ?? '')))) j++;
      toks.push({ k: 'num', v: src.slice(i, j) });
      i = j;
    } else if (WORD_START.test(c)) {
      let j = i + 1;
      while (j < n && WORD_PART.test(src[j]!)) j++;
      toks.push({ k: 'word', v: src.slice(i, j) });
      i = j;
    } else {
      const two = src.slice(i, i + 2);
      if (two === '<>' || two === '<=' || two === '>=' || two === '=~') {
        toks.push({ k: 'p', v: two });
        i += 2;
      } else {
        toks.push({ k: 'p', v: c });
        i++;
      }
    }
  }
  return { toks, errors };
}

// ---------------------------------------------------------------- analysis

type Target =
  | { kind: 'var'; name: string }
  | { kind: 'node'; labels: string[]; name?: string }
  | { kind: 'rel'; types: string[]; name?: string };

interface NodeInfo {
  name?: string;
  labels: string[];
}
interface RelUse {
  types: string[];
  from: NodeInfo | undefined; // textual left node
  to: NodeInfo | undefined; // textual right node
  dir: 'out' | 'in' | 'none';
  varLen: boolean;
}
interface KeyUse {
  target: Target;
  key: string;
  literals: string[]; // string literals it is compared with via = or IN (<> is a harmless query, never a violation)
  ref: string;
}
interface Pending {
  kind: 'node' | 'rel';
  owners: string[];
  key: string;
  literal: string;
  violation: Violation;
}

const OPENERS: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
const CLOSERS = new Set([')', ']', '}']);
const isP = (t: Tok | undefined, v: string) => t !== undefined && t.k === 'p' && t.v === v;
const isWord = (t: Tok | undefined, v?: string) =>
  t !== undefined && t.k === 'word' && (v === undefined || (!t.quoted && t.v.toUpperCase() === v));

function matching(toks: Tok[], open: number): number {
  const stack: string[] = [];
  for (let i = open; i < toks.length; i++) {
    const t = toks[i]!;
    if (t.k !== 'p') continue;
    if (OPENERS[t.v]) stack.push(OPENERS[t.v]!);
    else if (CLOSERS.has(t.v)) {
      if (stack.pop() !== t.v) return -1;
      if (stack.length === 0) return i;
    }
  }
  return -1;
}

/** `:A|B&C:D` and friends starting at a ':' token. Negated names are checked for existence but not bound. */
function labelExpr(toks: Tok[], at: number): { names: { name: string; neg: boolean }[]; next: number } {
  const names: { name: string; neg: boolean }[] = [];
  let j = at;
  while (isP(toks[j], ':')) {
    j++;
    for (;;) {
      let neg = false;
      while (isP(toks[j], '!')) {
        neg = !neg;
        j++;
      }
      if (toks[j]?.k === 'word') {
        names.push({ name: toks[j]!.v, neg });
        j++;
      } else if (isP(toks[j], '%')) j++;
      else break;
      if (isP(toks[j], '|') || isP(toks[j], '&')) {
        j++;
        if (isP(toks[j], ':')) j++;
        continue;
      }
      break;
    }
  }
  return { names, next: j };
}

function analyze(cypher: string, cat: Catalog, checkValues: boolean): { violations: Violation[]; pending: Pending[] } {
  const { toks, errors } = tokenize(cypher);
  const violations: Violation[] = [];
  const pending: Pending[] = [];
  const seen = new Set<string>();
  const add = (v: Violation) => {
    const id = `${v.kind}|${v.token}`;
    if (seen.has(id)) return;
    seen.add(id);
    violations.push(v);
  };

  for (const e of errors) add({ kind: 'syntax', token: e, detail: e });
  if (toks.length === 0) add({ kind: 'syntax', token: '', detail: 'empty query' });
  {
    const stack: string[] = [];
    for (const t of toks) {
      if (t.k !== 'p') continue;
      if (OPENERS[t.v]) stack.push(OPENERS[t.v]!);
      else if (CLOSERS.has(t.v) && stack.pop() !== t.v) {
        add({ kind: 'syntax', token: t.v, detail: `unbalanced '${t.v}'` });
        stack.length = 0;
        break;
      }
    }
    if (stack.length) add({ kind: 'syntax', token: stack[stack.length - 1]!, detail: `unclosed '${stack[stack.length - 1]}'` });
  }

  const labelSet = new Set(cat.labels.map((l) => l.name));
  const typeSet = new Set(cat.relTypes.map((r) => r.type));

  const nodeVars = new Map<string, Set<string>>(); // var -> labels it was ever bound with
  const relVars = new Map<string, Set<string>>();
  const nodeByOpen = new Map<number, NodeInfo>();
  const nodeByClose = new Map<number, NodeInfo>();
  const rels: RelUse[] = [];
  const keyUses: KeyUse[] = [];
  const braceOwner = new Map<number, Target>(); // '{' index -> whose property map it is
  const skipColon = new Set<number>();

  const checkLabel = (name: string) => {
    if (!labelSet.has(name)) add({ kind: 'label', token: name, detail: `no label '${name}' in the store; labels: ${[...labelSet].join(', ')}` });
  };
  const bind = (m: Map<string, Set<string>>, name: string | undefined, vals: string[]) => {
    if (name === undefined || vals.length === 0) return;
    const s = m.get(name) ?? new Set<string>();
    for (const v of vals) s.add(v);
    m.set(name, s);
  };

  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;

    // Node pattern: ( var? :Label ... ) or an unlabeled ( var? ) hanging off a relationship.
    if (isP(t, '(')) {
      let j = i + 1;
      let name: string | undefined;
      if (toks[j]?.k === 'word' && (isP(toks[j + 1], ':') || isP(toks[j + 1], ')') || isP(toks[j + 1], '{'))) name = toks[j++]!.v;
      const labelled = isP(toks[j], ':');
      const close = matching(toks, i);
      const touching = isP(toks[i - 1], '-') || isP(toks[i - 1], '>') || isP(toks[close + 1], '-') || isP(toks[close + 1], '<');
      if (close > 0 && (labelled || (touching && (isP(toks[j], ')') || isP(toks[j], '{'))))) {
        const le = labelExpr(toks, j);
        for (const l of le.names) checkLabel(l.name);
        const labels = le.names.filter((l) => !l.neg).map((l) => l.name);
        const info: NodeInfo = { name, labels };
        nodeByOpen.set(i, info);
        nodeByClose.set(close, info);
        bind(nodeVars, name, labels);
        if (isP(toks[le.next], '{')) braceOwner.set(le.next, { kind: 'node', labels, name });
        i = le.next - 1;
        continue;
      }
    }

    // Relationship pattern: -[ var? :TYPE|TYPE *1..3 {props} ]-
    if (isP(t, '[') && isP(toks[i - 1], '-')) {
      let j = i + 1;
      let name: string | undefined;
      const closeTok = (x: Tok | undefined) => isP(x, ':') || isP(x, '*') || isP(x, ']') || isP(x, '{') || isWord(x, 'WHERE');
      if (toks[j]?.k === 'word' && !isWord(toks[j], 'WHERE') && closeTok(toks[j + 1])) name = toks[j++]!.v;
      const close = matching(toks, i);
      if (close > 0 && (closeTok(toks[j]) || name !== undefined)) {
        const le = labelExpr(toks, j);
        const types = le.names.map((l) => l.name);
        for (const ty of types) {
          if (!typeSet.has(ty)) add({ kind: 'rel_type', token: ty, detail: `no relationship type '${ty}' in the store; types: ${[...typeSet].join(', ')}` });
        }
        bind(relVars, name, types.filter((x) => typeSet.has(x)));
        // find '{' directly inside this bracket for the rel's property map
        for (let k = le.next; k < close; k++) {
          if (isP(toks[k], '{')) {
            braceOwner.set(k, { kind: 'rel', types, name });
            break;
          }
        }
        const incoming = isP(toks[i - 2], '<');
        const outgoing = isP(toks[close + 1], '-') && isP(toks[close + 2], '>');
        const leftIdx = incoming ? i - 3 : i - 2;
        const rightIdx = isP(toks[close + 1], '-') ? (outgoing ? close + 3 : close + 2) : -1;
        const varLen = toks.slice(le.next, close).some((x) => isP(x, '*'));
        rels.push({
          types,
          from: nodeByClose.get(leftIdx),
          to: nodeByOpen.get(rightIdx),
          dir: incoming === outgoing ? 'none' : outgoing ? 'out' : 'in',
          varLen,
        });
        i = le.next - 1;
        continue;
      }
    }

    // Property map { key: value, ... }: only when it opens with `key :` (or is empty); otherwise a subquery block.
    if (isP(t, '{')) {
      const first = toks[i + 1];
      const isMap = isP(first, '}') || isP(first, '.') || ((first?.k === 'word' || first?.k === 'str') && isP(toks[i + 2], ':'));
      if (isMap) {
        const close = matching(toks, i);
        const owner = braceOwner.get(i);
        let k = i + 1;
        while (close > 0 && k < close) {
          const key = toks[k]!;
          let depth = 0;
          let e = k;
          for (; e < close; e++) {
            const x = toks[e]!;
            if (x.k === 'p' && OPENERS[x.v]) depth++;
            else if (x.k === 'p' && CLOSERS.has(x.v)) depth--;
            else if (depth === 0 && isP(x, ',')) break;
          }
          if ((key.k === 'word' || key.k === 'str') && isP(toks[k + 1], ':')) {
            skipColon.add(k + 1);
            if (owner) {
              const v = toks.slice(k + 2, e);
              const lit = v.length === 1 && v[0]!.k === 'str' ? [v[0]!.v] : [];
              keyUses.push({ target: owner, key: key.v, literals: lit, ref: key.v });
            }
          }
          k = e + 1;
        }
      }
      continue;
    }

    // var:Label predicate (WHERE n:Entity), outside maps and patterns.
    if (isP(t, ':') && !skipColon.has(i) && toks[i - 1]?.k === 'word' && !isP(toks[i - 2], '.') && toks[i + 1]?.k === 'word') {
      const le = labelExpr(toks, i);
      for (const l of le.names) checkLabel(l.name);
      bind(nodeVars, toks[i - 1]!.v, le.names.filter((l) => !l.neg).map((l) => l.name));
      i = le.next - 1;
      continue;
    }

    // var.key, optionally compared with string literals.
    if (t.k === 'word' && isP(toks[i + 1], '.') && toks[i + 2]?.k === 'word' && !isP(toks[i - 1], '.') && !isP(toks[i + 3], '(')) {
      const key = toks[i + 2]!.v;
      const literals: string[] = [];
      const a = toks[i + 3];
      const b = toks[i + 4];
      if (isP(a, '=') && b?.k === 'str' && !isP(toks[i + 5], '+')) literals.push(b.v);
      else if (isWord(a, 'IN') && isP(b, '[')) {
        let k = i + 5;
        const lits: string[] = [];
        let pure = true;
        while (k < toks.length && !isP(toks[k], ']')) {
          if (toks[k]!.k === 'str') lits.push(toks[k]!.v);
          else if (!isP(toks[k], ',')) pure = false;
          k++;
        }
        if (pure) literals.push(...lits);
      } else if (isP(toks[i - 1], '=')) {
        if (toks[i - 2]?.k === 'str' && !isP(toks[i - 3], '+') && !isP(toks[i - 3], '.')) literals.push(toks[i - 2]!.v);
      }
      keyUses.push({ target: { kind: 'var', name: t.v }, key, literals, ref: `${t.v}.${key}` });
      i += 2;
    }
  }

  // ---- resolution (all bindings are known now)
  const validLabels = (ls: Iterable<string>) => [...ls].filter((l) => labelSet.has(l));
  const resolve = (t: Target): { kind: 'node' | 'rel'; owners: string[] } | null => {
    if (t.kind === 'var') {
      const n = nodeVars.get(t.name);
      const r = relVars.get(t.name);
      if (n && r) return null;
      if (n) {
        const o = validLabels(n);
        return o.length ? { kind: 'node', owners: o } : null;
      }
      if (r && r.size) return { kind: 'rel', owners: [...r] };
      return null;
    }
    if (t.kind === 'node') {
      let o = validLabels(t.labels);
      if (o.length === 0 && t.labels.length === 0 && t.name !== undefined) o = validLabels(nodeVars.get(t.name) ?? []);
      return o.length ? { kind: 'node', owners: o } : null;
    }
    let o = t.types.filter((x) => typeSet.has(x));
    if (o.length === 0 && t.types.length === 0 && t.name !== undefined) o = [...(relVars.get(t.name) ?? [])];
    return o.length ? { kind: 'rel', owners: o } : null;
  };

  for (const u of keyUses) {
    const r = resolve(u.target);
    if (!r) continue;
    const infos = r.owners.map((o) => propOf(cat, r.kind, o, u.key));
    const known = infos.filter((x): x is NonNullable<typeof x> => x !== undefined);
    if (known.length === 0) {
      if (r.kind === 'node' && u.key === 'node_id') continue;
      add({
        kind: 'prop_key',
        token: u.ref,
        detail: `${r.owners.join('|')} has no property '${u.key}'; keys: ${[...new Set(cat.props.filter((p) => p.ownerKind === r.kind && r.owners.includes(p.owner)).map((p) => p.key))].join(', ')}`,
      });
      continue;
    }
    if (!checkValues || infos.length !== known.length) continue;
    if (!known.every((p) => p.kind === 'enum')) continue;
    for (const lit of u.literals) {
      if (known.some((p) => p.top.some((x) => String(x.value) === lit))) continue;
      const violation: Violation = {
        kind: 'value',
        token: `${u.ref} = '${lit}'`,
        detail: `'${lit}' is not a value of ${r.owners.join('|')}.${u.key}; values: ${known
          .flatMap((p) => p.top.map((x) => String(x.value)))
          .slice(0, 25)
          .join(', ')}`,
      };
      const incomplete = known.filter((p) => p.top.length < p.distinct);
      if (incomplete.length === 0) add(violation);
      else
        pending.push({
          kind: r.kind,
          owners: r.owners.filter((_, ix) => infos[ix]!.top.length < infos[ix]!.distinct),
          key: u.key,
          literal: lit,
          violation,
        });
    }
  }

  for (const r of rels) {
    if (r.dir === 'none' || r.varLen) continue;
    const types = r.types.filter((x) => typeSet.has(x));
    if (types.length === 0 || types.length !== r.types.length) continue;
    const ends = (n: NodeInfo | undefined): string[] | null => {
      if (!n) return null;
      let ls = validLabels(n.labels);
      if (ls.length === 0 && n.name !== undefined) ls = validLabels(nodeVars.get(n.name) ?? []);
      return ls.length ? ls : null;
    };
    const src = ends(r.dir === 'out' ? r.from : r.to);
    const dst = ends(r.dir === 'out' ? r.to : r.from);
    if (!src && !dst) continue;
    const fits = (ty: string) =>
      cat.relTypes.some((x) => x.type === ty && (!src || src.includes(x.from)) && (!dst || dst.includes(x.to)));
    if (types.some(fits)) continue;
    const real = cat.relTypes
      .filter((x) => types.includes(x.type))
      .map((x) => `(${x.from})-[:${x.type}]->(${x.to})`)
      .join(', ');
    const written = `(${src ? src.join('|') : ''})-[:${types.join('|')}]->(${dst ? dst.join('|') : ''})`;
    add({ kind: 'direction', token: written, detail: `in the store only ${real}` });
  }

  return { violations, pending };
}
