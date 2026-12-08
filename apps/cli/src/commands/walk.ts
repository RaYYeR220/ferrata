import { createInterface } from 'node:readline';
import { Cursor, ensureLedgerSchema, recordWalk, type AnswerResult, type AnswerSpec, type Catalog, type FindHit, type Menu, type Op, type Refusal, type Scalar } from '@ferrata/core';
import { capAnswer } from '@ferrata/agent';
import { jsonSafe, openStore, pagedLine } from './common';

export interface WalkOptions {
  store?: string;
  goal?: string;
  record?: boolean;
}

type Choice = { label: string; run: (c: Cursor) => Promise<unknown> };

const OPS: Op[] = ['=', '<>', 'IN', 'CONTAINS', 'STARTS WITH', '>', '>=', '<', '<=', 'IS NULL', 'IS NOT NULL'];
const fmt = (n: number) => n.toLocaleString('en-US');
const show = (v: unknown) => (typeof v === 'string' ? `'${v}'` : String(v));

/** "'a b'" -> a b; 12 -> 12; true -> true. */
function scalar(raw: string): Scalar {
  const t = raw.trim();
  const q = /^(['"])(.*)\1$/.exec(t);
  if (q) return q[2]!;
  if (t === 'true') return true;
  if (t === 'false') return false;
  if (t !== '' && Number.isFinite(Number(t))) return Number(t);
  return t;
}

/** `key op value` where op may be two words (STARTS WITH, IS NULL). */
export function parseFilter(rest: string): { key: string; op: Op; value?: Scalar | Scalar[] } | string {
  const m = /^(\S+)\s+(.+)$/.exec(rest.trim());
  if (!m) return 'usage: f <key> <op> <value>   ops: ' + OPS.join(' ');
  const key = m[1]!;
  const tail = m[2]!;
  const upper = tail.toUpperCase();
  const op = [...OPS].sort((a, b) => b.length - a.length).find((o) => upper === o || upper.startsWith(o + ' '));
  if (!op) return `unknown operator in "${tail}"; ops: ${OPS.join(' ')}`;
  const valueText = tail.slice(op.length).trim();
  if (op === 'IS NULL' || op === 'IS NOT NULL') return { key, op };
  if (valueText === '') return `${op} needs a value: f ${key} ${op} <value>`;
  if (op === 'IN') return { key, op, value: valueText.replace(/^\[|\]$/g, '').split(',').map(scalar) };
  return { key, op, value: scalar(valueText) };
}

function menuChoices(menu: Menu): Choice[] {
  const out: Choice[] = [];
  for (const h of menu.hops) out.push({ label: `hop ${h.type} ${h.dir} -> ${h.label}  (${fmt(h.nodes)} nodes, ${fmt(h.edges)} edges)`, run: (c) => c.hop(h.type, h.dir, h.label) });
  for (const p of menu.props) {
    for (const t of p.top ?? []) {
      if (p.kind !== 'enum' && p.kind !== 'bool') continue;
      out.push({ label: `filter ${p.key} = ${show(t.value)}  (${fmt(t.count)})`, run: (c) => c.filter(p.key, '=', t.value) });
    }
  }
  return out;
}

function startChoices(cat: Catalog): Choice[] {
  return cat.labels.map((l) => ({ label: `start ${l.name}  (${fmt(l.count)} nodes)`, run: (c: Cursor) => c.start(l.name) }));
}

function printRefusal(r: Refusal): void {
  console.log(`refused (${r.code}): ${r.message}`);
  for (const s of r.suggestions.slice(0, 8)) console.log(`  try: ${JSON.stringify(s, jsonSafe)}`);
}

function printMenu(menu: Menu): Choice[] {
  console.log(`at ${menu.at.v} (${menu.at.label}): ${fmt(menu.at.size)}${menu.at.sizeCapped ? '+' : ''} nodes`);
  const choices = menuChoices(menu);
  choices.forEach((c, i) => console.log(`  ${i + 1}. ${c.label}`));
  const free = menu.props.filter((p) => p.kind !== 'enum' && p.kind !== 'bool').map((p) => p.key);
  if (free.length) console.log(`  other properties (use f <key> <op> <value>): ${free.join(', ')}`);
  if (menu.samples.length) console.log(`  e.g. ${menu.samples.map((s) => `${s.name ?? '?'} [${s.nodeId}]`).join('; ')}`);
  return choices;
}

function printHits(hits: FindHit[]): Choice[] {
  const choices: Choice[] = hits.map((h) => ({ label: `focus ${h.nodeId}  ${h.name} (${h.label}, degree ${fmt(h.degree)})`, run: (c: Cursor) => c.focus(h.nodeId) }));
  if (!hits.length) console.log('no matches');
  choices.forEach((c, i) => console.log(`  ${i + 1}. ${c.label}`));
  return choices;
}

const HELP = [
  'commands:',
  '  <number>                 take that numbered choice',
  '  f <key> <op> <value>     filter, e.g. f jurisdiction_description = Panama',
  '  find <text>              look up nodes by name',
  '  focus <node_id>          stand on one node',
  '  look                     show the menu again',
  '  back                     undo the last step',
  '  answer [count|list]      finish: count the frontier or list it (default list)',
  '  quit                     leave',
].join('\n');

/** `ferrata walk`: a readline REPL over the cursor. Works with piped stdin. */
export async function walk(o: WalkOptions): Promise<number> {
  const store = await openStore({ store: o.store, readOnly: !o.record, names: true });
  try {
    if (o.record) await ensureLedgerSchema(store.engine);
    const cursor = new Cursor(store.engine, store.catalog, { goal: o.goal ?? '' });
    const tty = !!process.stdin.isTTY;
    const t0 = Date.now();
    let choices: Choice[] = startChoices(store.catalog);
    let at: string | null = null;
    let last: AnswerResult | undefined;
    console.log('ferrata walk: pick a number or type a command (help for the list).');
    choices.forEach((c, i) => console.log(`  ${i + 1}. ${c.label}`));

    const step = async (r: { ok: boolean; menu?: Menu; refusal?: Refusal }) => {
      if (!r.ok) return printRefusal(r.refusal!);
      at = r.menu!.at.v;
      choices = printMenu(r.menu!);
    };

    const rl = createInterface({ input: process.stdin, terminal: false });
    if (tty) process.stdout.write('> ');
    for await (const raw of rl) {
      const line = raw.trim();
      try {
        if (line === '') {
          /* nothing */
        } else if (/^(q|quit|exit)$/i.test(line)) {
          break;
        } else if (/^(h|help|\?)$/i.test(line)) {
          console.log(HELP);
        } else if (/^\d+$/.test(line)) {
          const c = choices[Number(line) - 1];
          if (!c) console.log(`no choice ${line}; there are ${choices.length}`);
          else {
            const r = (await c.run(cursor)) as { ok: boolean; menu?: Menu; refusal?: Refusal };
            await step(r);
          }
        } else if (/^f(ilter)?\s/i.test(line)) {
          const f = parseFilter(line.replace(/^\S+\s+/, ''));
          if (typeof f === 'string') console.log(f);
          else await step(await cursor.filter(f.key, f.op, f.value));
        } else if (/^find\s/i.test(line)) {
          const r = await cursor.find(line.replace(/^\S+\s+/, ''));
          if (!r.ok) printRefusal(r.refusal);
          else {
            if (r.note) console.log(r.note);
            choices = printHits(r.hits);
          }
        } else if (/^focus\s+\d+$/i.test(line)) {
          await step(await cursor.focus(Number(line.split(/\s+/)[1])));
        } else if (/^look$/i.test(line)) {
          await step(await cursor.look());
        } else if (/^back$/i.test(line)) {
          await step(await cursor.back());
        } else if (/^answer(\s+(count|list))?$/i.test(line)) {
          if (!at) console.log('nothing to answer yet: pick a start first');
          else {
            const kind = (line.split(/\s+/)[1] ?? 'list').toLowerCase();
            const spec: AnswerSpec = kind === 'count' ? { return: [{ v: at, agg: 'count', as: 'count' }] } : { return: [{ v: at }], limit: 25 };
            const r = await cursor.answer(spec);
            if (!r.ok) printRefusal(r.refusal);
            else {
              last = r.result;
              console.log('cypher:');
              console.log(r.result.cypher.replace(/^/gm, '  '));
              console.log(`params: ${JSON.stringify(r.result.params, jsonSafe)}`);
              if (r.result.paged) console.log(pagedLine(r.result.paged));
              const c = capAnswer(r.result, { rows: 20, chars: 6000 });
              console.log(`rows (${c.rowCount}${c.truncated ? ', truncated' : ''}):`);
              for (const row of c.rows) console.log(`  ${JSON.stringify(row, jsonSafe)}`);
            }
          }
        } else {
          console.log(`unknown command "${line}"; type help`);
        }
      } catch (e) {
        console.log(`error: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`);
      }
      if (tty) process.stdout.write('> ');
    }
    rl.close();
    if (o.record && last) {
      const s = cursor.state();
      const { walkId } = await recordWalk(store.engine, { goal: o.goal ?? '(walk)', method: 'human', steps: s.steps, pattern: s.pattern, outcome: 'answered', cypher: last.cypher, params: last.params, ...(last.paged ? { paged: last.paged } : {}), ms: Date.now() - t0 }, undefined);
      console.log(`recorded walk ${walkId}`);
    }
    return 0;
  } finally {
    await store.close();
  }
}
