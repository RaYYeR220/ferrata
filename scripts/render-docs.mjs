#!/usr/bin/env node
// Fills every number in the evidence docs from the file that holds it, so no number in them is typed by hand.
// A number sits between `<!-- num:key -->` and `<!-- /num -->`; this script owns what is in between.
//
// Sources (a missing source renders "pending", never a made-up number):
//   eval columns    the summary.json and per-question JSONL each column of scripts/facts.json `eval.columns` names;
//                   within a column, Ferrata against each baseline question by question (paired counts and an exact
//                   McNemar test); `eval.pairs` compares any two runs the same way; `eval.history` lists the columns
//                   whose F runs make up Ferrata's version history
//   gold            eval/gold/offshoreleaks-test.json, parity.json, headline-set.json, offshoreleaks-train-sample.json,
//                   eval/questions/offshoreleaks-test.json, eval/results/tuning/subset.json
//   store           stores/offshoreleaks/manifest.json, stores/offshoreleaks-slice/{manifest,slice}.json,
//                   apps/web/public/seed/manifest.json
//   story           apps/web/src/landing/data.json (counts from Neo4j's demo server and the story walk as the
//                   workbench runs it, with the compiler's own Cypher)
//   measured/links  scripts/facts.json (timings measured by hand on a full-store smoke run, counts taken by hand on
//                   the full store, and URLs)
// Both stores' manifests are also checked against the checkout: every part they reference must be there, whole.
//
//   node scripts/render-docs.mjs                rewrite the docs in place
//   node scripts/render-docs.mjs --check        exit 1 when any marker is stale, unknown or unclosed; writes nothing
//   node scripts/render-docs.mjs --final        as --check, and also exit 1 while any marker is still "pending"
//   node scripts/render-docs.mjs --show <key>   print one value and the file it comes from
//   --root <dir>                                render another checkout (the tests use a fixture)
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const PENDING = 'pending';
const METHODS = ['T1', 'T2', 'F', 'FR'];
const WALKED = new Set(['F', 'FR']);
const DEFAULT_DOCS = ['README.md', 'JUDGES.md', 'CLAIMS.md', 'CHALLENGE_CHECKLIST.md'];
const MARKER = /<!-- num:([^\s>]+) -->([\s\S]*?)<!-- \/num -->/g;

const int = (n) => Math.round(n).toLocaleString('en-US');
const pct = (x) => `${(x * 100).toFixed(1)}%`;
const frac = (a, b) => `${int(a)} / ${int(b)}`;
const mb = (bytes) => `${(bytes / 1e6).toFixed(1)} MB`;
const usd = (x) => (x >= 1 ? `$${x.toFixed(2)}` : x >= 0.001 ? `$${x.toFixed(3)}` : `$${x.toPrecision(2)}`);
const plural = (n, one, many = `${one}s`) => `${int(n)} ${n === 1 ? one : many}`;
const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

/** Every value the docs may reference, keyed, with the file it came from. */
export function collect(root) {
  const values = new Map();
  const problems = [];
  const cache = new Map();
  const readJson = (rel) => {
    if (cache.has(rel)) return cache.get(rel);
    const p = join(root, rel);
    let v = null;
    if (existsSync(p)) {
      try {
        v = JSON.parse(readFileSync(p, 'utf8'));
      } catch (e) {
        problems.push(`${rel}: not valid JSON (${e instanceof Error ? e.message : e})`);
      }
    }
    cache.set(rel, v);
    return v;
  };
  const set = (key, value, source, detail) => values.set(key, { value: value ?? PENDING, source, detail });
  const pending = (key, source) => set(key, PENDING, source);

  const facts = readJson('scripts/facts.json') ?? {};

  // ---------------------------------------------------------------- measured facts and links (typed once, here)
  // Nested blocks (e.g. counted.ledger) become dotted keys; `_about` notes say where the numbers came from.
  const facts1 = (group, obj, prefix) => {
    for (const [k, v] of Object.entries(obj ?? {})) {
      if (k.startsWith('_')) continue;
      const key = `${prefix}.${k}`;
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        facts1(group, v, key);
        continue;
      }
      set(key, typeof v === 'number' ? int(v) : String(v), 'scripts/facts.json');
      // A bare URL right after a marker is not autolinked, so links also come as a Markdown link.
      if (group === 'links') set(`${key}.link`, `[${v}](${v})`, 'scripts/facts.json');
    }
  };
  for (const group of ['measured', 'counted', 'links', 'relate']) facts1(group, facts[group], group);

  // ---------------------------------------------------------------- eval columns
  const setName = facts.eval?.set ?? 'headline';
  const headlineIds = (() => {
    const h = readJson('eval/gold/headline-set.json');
    const items = h?.test?.items;
    return Array.isArray(items) ? new Set(items.filter((i) => i.headline).map((i) => i.id)) : null;
  })();
  const goldOkIds = (() => {
    const g = readJson('eval/gold/offshoreleaks-test.json');
    return Array.isArray(g) ? new Set(g.filter((e) => e.status === 'ok').map((e) => e.id)) : null;
  })();
  const setIds = setName === 'goldOk' ? goldOkIds : headlineIds;
  const goldById = (() => {
    const g = readJson('eval/gold/offshoreleaks-test.json');
    return Array.isArray(g) ? new Map(g.map((e) => [e.id, e])) : null;
  })();

  for (const [col, conf] of Object.entries(facts.eval?.columns ?? {})) {
    set(`${col}.label`, conf.label ?? col, 'scripts/facts.json');
    set(`${col}.note`, conf.note ?? PENDING, 'scripts/facts.json');
    const got = {};
    const lines = {};
    for (const method of METHODS) {
      const ref = conf.runs?.[method];
      const summaryRel = typeof ref === 'object' && ref ? ref.summary ?? conf.summary : conf.summary;
      const key = typeof ref === 'object' && ref ? ref.key : ref;
      const p = `${col}.${method}`;
      const keys = ['acc', 'correct', 'produced', 'offSchema', 'offSchemaOfProduced', 'invalid', 'empty', 'errors', 'tieOrder',
        'calls', 'tokensIn', 'tokensOut', 'seconds', 'usd', 'usdPerQ', 'model', 'n', 'accAll', 'outcomes', 'stepCap', 'engineErrors',
        'wrong', 'wrongCount', 'wrongColumns'];
      for (const k of keys) pending(`${p}.${k}`, summaryRel ?? 'scripts/facts.json');
      if (!key || !summaryRel) continue;
      const summary = readJson(summaryRel);
      const r = summary?.results?.[key];
      const m = r?.[setName];
      if (!m || m.missing !== 0 || !isNum(m.n) || m.n === 0) continue;

      const jsonlRel = join(dirname(summaryRel), `${key}.jsonl`).replace(/\\/g, '/');
      const pin = facts.eval?.pins?.[jsonlRel];
      if (pin) {
        const jp = join(root, jsonlRel);
        const digest = existsSync(jp) ? sha256(readFileSync(jp)) : null;
        if (digest !== pin) {
          problems.push(`${col}: ${jsonlRel} ${digest ? 'changed since the column was pinned' : 'is missing'} (pin ${pin.slice(0, 12)}…); point the column at the run it describes in scripts/facts.json`);
          continue;
        }
      }

      const src = `${summaryRel} results.${key}.${setName}`;
      got[method] = m;
      if (setIds && existsSync(join(root, jsonlRel))) {
        const text = readFileSync(join(root, jsonlRel), 'utf8');
        lines[method] = { rel: jsonlRel, byQ: verdicts(text, setIds) };
        // Queries that ran and came back wrong, and how many of those return a different number of columns from the gold.
        if (goldById) {
          const w = wrongAnswers(text, setIds, goldById);
          set(`${p}.wrong`, frac(w.wrong, m.n), `${jsonlRel} + eval/gold/offshoreleaks-test.json`);
          set(`${p}.wrongCount`, int(w.wrong), `${jsonlRel} + eval/gold/offshoreleaks-test.json`);
          set(`${p}.wrongColumns`, int(w.columns), `${jsonlRel} + eval/gold/offshoreleaks-test.json`, w.detail);
        }
      }
      if (isNum(m.accuracy)) set(`${p}.acc`, pct(m.accuracy), src);
      set(`${p}.correct`, frac(m.correct, m.scored), src);
      set(`${p}.produced`, frac(m.produced, m.n), src);
      set(`${p}.offSchema`, frac(m.hallucinated, m.n), src);
      set(`${p}.offSchemaOfProduced`, frac(m.hallucinated, m.produced), src);
      set(`${p}.invalid`, frac(m.invalid, m.n), src);
      set(`${p}.empty`, frac(m.empty, m.n), src);
      set(`${p}.errors`, frac(m.methodErrors, m.n), src);
      set(`${p}.tieOrder`, int(m.matchTieOrder ?? 0), src);
      if (isNum(m.meanCalls)) set(`${p}.calls`, m.meanCalls.toFixed(1), src);
      if (isNum(m.meanTokensIn)) set(`${p}.tokensIn`, int(m.meanTokensIn), src);
      if (isNum(m.meanTokensOut)) set(`${p}.tokensOut`, int(m.meanTokensOut), src);
      if (isNum(m.meanMs)) set(`${p}.seconds`, `${(m.meanMs / 1000).toFixed(1)} s`, src);
      // A run billed to a subscription (every line on the set says so, and nothing was charged) has no per-call price.
      const subscription = m.totalUsd === 0 && setIds && existsSync(join(root, jsonlRel)) && billedTo(readFileSync(join(root, jsonlRel), 'utf8'), setIds) === 'subscription';
      if (isNum(m.totalUsd)) set(`${p}.usd`, subscription ? SUBSCRIPTION : usd(m.totalUsd), subscription ? jsonlRel : src);
      if (isNum(m.meanUsd)) set(`${p}.usdPerQ`, subscription ? SUBSCRIPTION : usd(m.meanUsd), subscription ? jsonlRel : src);
      if (Array.isArray(r.models) && r.models.length) set(`${p}.model`, r.models.join(', '), src);
      set(`${p}.n`, int(m.n), src);
      const all = r.goldOk;
      if (all && all.missing === 0 && isNum(all.accuracy)) set(`${p}.accAll`, `${pct(all.accuracy)} (${frac(all.correct, all.scored)})`, `${summaryRel} results.${key}.goldOk`);

      if (WALKED.has(method) && setIds && existsSync(join(root, jsonlRel))) {
        const o = outcomes(readFileSync(join(root, jsonlRel), 'utf8'), setIds);
        if (o.n === m.n) {
          set(`${p}.outcomes`, o.text, jsonlRel, o.detail);
          set(`${p}.stepCap`, frac(o.stepCap, o.n), jsonlRel);
          set(`${p}.engineErrors`, `${frac(o.engine, o.n)}${o.kinds.length ? ` (${o.kinds.join(', ')})` : ''}`, jsonlRel, o.detail);
        }
      }
    }

    const first = got.F ?? got.FR ?? got.T1 ?? got.T2;
    const modelOf = (meth) => values.get(`${col}.${meth}.model`)?.value;
    const model = ['F', 'FR', 'T1', 'T2'].map(modelOf).find((x) => x && x !== PENDING);
    set(`${col}.model`, model ?? PENDING, conf.summary);
    set(`${col}.n`, first ? int(first.n) : PENDING, conf.summary);
    // Ferrata against each baseline, question by question, on the same set.
    const vs = {};
    for (const [base, name] of [['T1', 'one-shot text2cypher'], ['T2', 'agentic text2cypher']]) {
      const k = `${col}.vs${base}`;
      for (const f of ['onlyF', 'onlyBase', 'both', 'neither', 'p', 'text']) pending(`${k}.${f}`, conf.summary);
      if (!lines.F || !lines[base] || !setIds) continue;
      const c = pairCounts(lines.F.byQ, lines[base].byQ, setIds);
      vs[base] = c;
      const src = `${lines.F.rel} × ${lines[base].rel}`;
      set(`${k}.onlyF`, int(c.onlyA), src);
      set(`${k}.onlyBase`, int(c.onlyB), src);
      set(`${k}.both`, int(c.both), src);
      set(`${k}.neither`, int(c.neither), src);
      set(`${k}.p`, c.p.toFixed(2), src);
      set(`${k}.text`, `Ferrata alone right on ${int(c.onlyA)}, ${name} alone on ${int(c.onlyB)}, both on ${int(c.both)}, neither on ${int(c.neither)} (exact McNemar p = ${c.p.toFixed(2)})`, src);
    }
    set(`${col}.verdict`, verdict(got.F, got.T1, got.T2, vs.T1), conf.summary);
    set(`${col}.verdictShort`, got.F && got.T1 && isNum(got.F.accuracy) && isNum(got.T1.accuracy) ? `${standing(got.F, got.T1, vs.T1)} one-shot text2cypher` : PENDING, conf.summary);
    // A column with no finished run is work in progress: its method is a plan, not something to rerun yet.
    const mapped = METHODS.filter((meth) => conf.runs?.[meth]).length;
    const done = Object.keys(got).length;
    set(`${col}.state`, done === 0 ? 'in progress, with no runs or results in this repository yet' : done < mapped ? `partial: ${done} of ${mapped} runs` : 'complete', conf.summary);
  }

  // ---------------------------------------------------------------- any two runs, question by question
  const resultsDir = 'eval/results';
  for (const [name, conf] of Object.entries(facts.eval?.pairs ?? {})) {
    const k = `pair.${name}`;
    for (const f of ['onlyA', 'onlyB', 'both', 'neither', 'flips', 'p']) pending(`${k}.${f}`, resultsDir);
    const rels = [conf.a, conf.b].map((run) => `${conf.dir ?? resultsDir}/${run}.jsonl`);
    if (!setIds || !rels.every((rel) => existsSync(join(root, rel)))) continue;
    const bad = rels.filter((rel) => facts.eval?.pins?.[rel] && facts.eval.pins[rel] !== sha256(readFileSync(join(root, rel))));
    if (bad.length) {
      for (const rel of bad) problems.push(`pair ${name}: ${rel} changed since it was pinned; update scripts/facts.json`);
      continue;
    }
    const [A, B] = rels.map((rel) => verdicts(readFileSync(join(root, rel), 'utf8'), setIds));
    const c = pairCounts(A, B, setIds);
    const src = rels.join(' × ');
    set(`${k}.onlyA`, int(c.onlyA), src);
    set(`${k}.onlyB`, int(c.onlyB), src);
    set(`${k}.both`, int(c.both), src);
    set(`${k}.neither`, int(c.neither), src);
    set(`${k}.flips`, int(c.onlyA + c.onlyB), src);
    set(`${k}.p`, c.p.toFixed(2), src);
  }

  // ---------------------------------------------------------------- Ferrata's version history
  const history = (facts.eval?.history ?? []).map((col) => {
    const conf = facts.eval?.columns?.[col];
    const ref = conf?.runs?.F;
    const summaryRel = typeof ref === 'object' && ref ? ref.summary ?? conf.summary : conf?.summary;
    const key = typeof ref === 'object' && ref ? ref.key : ref;
    const m = summaryRel && key ? readJson(summaryRel)?.results?.[key]?.[setName] : null;
    return m && m.missing === 0 ? m : null;
  });
  const hsrc = 'scripts/facts.json eval.history';
  if (history.length && history.every(Boolean)) {
    set('history.runs', int(history.length), hsrc);
    set('history.offSchemaRuns', int(history.filter((m) => m.hallucinated > 0).length), hsrc);
    set('history.emptyRuns', int(history.filter((m) => m.empty > 0).length), hsrc);
  } else for (const k of ['runs', 'offSchemaRuns', 'emptyRuns']) pending(`history.${k}`, hsrc);

  // ---------------------------------------------------------------- gold answers (Neo4j's demo server) and parity
  const gold = readJson('eval/gold/offshoreleaks-test.json');
  if (Array.isArray(gold)) {
    const by = (s) => gold.filter((e) => e.status === s).length;
    const src = 'eval/gold/offshoreleaks-test.json';
    set('gold.questions', int(gold.length), src);
    for (const s of ['ok', 'empty', 'timeout', 'error']) set(`gold.${s}`, int(by(s)), src, gold.filter((e) => e.status === s && s !== 'ok').map((e) => e.id).join(', ') || undefined);
    set('gold.excluded', int(gold.length - by('ok')), src);
    const dates = gold.map((e) => e.fetchedAt).filter(Boolean).sort();
    set('gold.date', dates.length ? String(dates[dates.length - 1]).slice(0, 10) : PENDING, src);
  } else for (const k of ['questions', 'ok', 'empty', 'timeout', 'error', 'excluded', 'date']) pending(`gold.${k}`, 'eval/gold/offshoreleaks-test.json');

  const questions = readJson('eval/questions/offshoreleaks-test.json');
  if (Array.isArray(questions)) {
    // officer_of runs Officer -> Entity; a gold query that walks it out of an Entity (or into one from the left) is reversed.
    const reversed = questions.filter((q) =>
      /\(\s*\w*\s*:\s*Entity\b[^)]*\)\s*-\s*\[[^\]]*:\s*officer_of\b[^\]]*\]\s*->/.test(q.cypher ?? '') ||
      /<-\s*\[[^\]]*:\s*officer_of\b[^\]]*\]\s*-\s*\(\s*\w*\s*:\s*Entity\b/.test(q.cypher ?? ''));
    const src = 'eval/questions/offshoreleaks-test.json';
    set('gold.reversedOfficerOf', int(reversed.length), src, reversed.map((q) => q.id).join(', '));
    if (Array.isArray(gold)) {
      const status = new Map(gold.map((e) => [e.id, e.status]));
      set('gold.reversedOfficerOfEmpty', int(reversed.filter((q) => status.get(q.id) === 'empty').length), `${src} + eval/gold/offshoreleaks-test.json`);
    } else pending('gold.reversedOfficerOfEmpty', src);
  } else for (const k of ['reversedOfficerOf', 'reversedOfficerOfEmpty']) pending(`gold.${k}`, 'eval/questions/offshoreleaks-test.json');

  const parity = readJson('eval/gold/parity.json')?.summary?.test;
  for (const k of ['okGold', 'identical', 'different', 'unverifiable', 'error', 'timeout']) {
    set(`parity.${k}`, parity && isNum(parity[k]) ? int(parity[k]) : PENDING, 'eval/gold/parity.json summary.test');
  }
  const head = readJson('eval/gold/headline-set.json')?.test;
  set('headline.size', head && isNum(head.size) ? int(head.size) : PENDING, 'eval/gold/headline-set.json test.size');
  set('headline.total', head && isNum(head.total) ? int(head.total) : PENDING, 'eval/gold/headline-set.json test.total');

  const train = readJson('eval/gold/offshoreleaks-train-sample.json');
  set('train.size', Array.isArray(train) ? int(train.length) : PENDING, 'eval/gold/offshoreleaks-train-sample.json');
  set('train.ok', Array.isArray(train) ? int(train.filter((e) => e.status === 'ok').length) : PENDING, 'eval/gold/offshoreleaks-train-sample.json');
  const tune = readJson('eval/results/tuning/subset.json');
  set('tune.size', tune && isNum(tune.size) ? int(tune.size) : PENDING, 'eval/results/tuning/subset.json');

  // ---------------------------------------------------------------- stores and the browser seed
  const partsOf = (m) => (m ? [...(m.node_parts ?? []), ...(m.rel_parts ?? [])] : []);
  // Every part a store's manifest references must be in the checkout, whole: a missing or truncated part (say, an
  // LFS pointer) makes the store unopenable, whatever the docs say about it.
  for (const store of ['stores/offshoreleaks', 'stores/offshoreleaks-slice']) {
    for (const part of partsOf(readJson(`${store}/manifest.json`))) {
      const p = join(root, store, part.path);
      if (!existsSync(p)) problems.push(`${store}: manifest part ${part.path} is missing from the checkout`);
      else if (isNum(part.bytes) && statSync(p).size !== part.bytes) problems.push(`${store}: manifest part ${part.path} has ${statSync(p).size} bytes, the manifest says ${part.bytes}`);
    }
  }
  const full = partsOf(readJson('stores/offshoreleaks/manifest.json'));
  const fullSrc = 'stores/offshoreleaks/manifest.json';
  set('store.mb', full.length ? mb(full.reduce((s, p) => s + p.bytes, 0)) : PENDING, fullSrc);
  set('store.parts', full.length ? int(full.length) : PENDING, fullSrc);
  set('store.maxPartMb', full.length ? mb(Math.max(...full.map((p) => p.bytes))) : PENDING, fullSrc);
  const sliceParts = partsOf(readJson('stores/offshoreleaks-slice/manifest.json'));
  set('slice.mb', sliceParts.length ? mb(sliceParts.reduce((s, p) => s + p.bytes, 0)) : PENDING, 'stores/offshoreleaks-slice/manifest.json');
  const slice = readJson('stores/offshoreleaks-slice/slice.json');
  const sliceSrc = 'stores/offshoreleaks-slice/slice.json';
  set('store.nodes', isNum(slice?.source?.nodes) ? int(slice.source.nodes) : PENDING, `${sliceSrc} source.nodes`);
  set('store.rels', isNum(slice?.source?.rels) ? int(slice.source.rels) : PENDING, `${sliceSrc} source.rels`);
  set('slice.nodes', isNum(slice?.slice?.counts?.total) ? int(slice.slice.counts.total) : PENDING, `${sliceSrc} slice.counts.total`);
  set('slice.maxNodes', isNum(slice?.slice?.maxNodes) ? int(slice.slice.maxNodes) : PENDING, `${sliceSrc} slice.maxNodes`);
  const seed = readJson('apps/web/public/seed/manifest.json');
  set('seed.mb', isNum(seed?.bytes) ? mb(seed.bytes) : PENDING, 'apps/web/public/seed/manifest.json bytes');

  // ---------------------------------------------------------------- the story walk
  const data = readJson('apps/web/src/landing/data.json');
  const g = data?.graph;
  const w = data?.walk;
  const dsrc = 'apps/web/src/landing/data.json';
  const exact = Array.isArray(g?.exactNamesakes) ? g.exactNamesakes.map((x) => x.degree) : null;
  const exactSlice = Array.isArray(w?.exact) ? w.exact.map((x) => x.degree) : null;
  const count = (list, pred) => (Array.isArray(list) ? list.find(pred)?.count : undefined);
  const story = {
    namesakes: g?.namesakeTotal,
    exact: exact?.length,
    panamaEdges: exact && Math.max(...exact),
    otherEdges: exact && Math.min(...exact),
    otherEdgesSlice: exactSlice && Math.min(...exactSlice),
    intermediaries: g?.intermediaries,
    entities: g?.entities,
    bviAll: count(g?.jurisdictions, (j) => j.code === 'BVI'),
    mfBvi: count(w?.jurisdictions, (j) => j.value === 'BVI'),
    shelf: count(w?.statuses, (s) => s.value === 'Shelf company'),
    officerCount: Array.isArray(w?.officers) ? w.officers.length : undefined,
    topOfficer: Array.isArray(w?.officers) ? w.officers[0]?.companies : undefined,
    dbHits: w?.profile?.dbHits,
  };
  for (const [k, v] of Object.entries(story)) set(`story.${k}`, isNum(v) ? int(v) : PENDING, dsrc);
  // The frontier after each pick of the story walk: all intermediaries, the chosen one, its companies, BVI, shelf, officers.
  for (let i = 0; i < 6; i++) set(`story.sizes.${i}`, isNum(w?.sizes?.[i]) ? int(w.sizes[i]) : PENDING, `${dsrc} walk.sizes`);
  set('story.officers', Array.isArray(w?.officers) && w.officers.length
    ? listJoin(w.officers.map((o) => `${o.name} (${int(o.companies)})`))
    : PENDING, dsrc);
  set('story.question', typeof w?.question === 'string' ? w.question : PENDING, dsrc);
  set('story.refusal', typeof w?.refusals?.value?.message === 'string' ? w.refusals.value.message : PENDING, dsrc);
  set('story.source', typeof g?.source === 'string' ? g.source : PENDING, dsrc);
  set('story.cypher', typeof w?.cypher === 'string' ? `\n\`\`\`cypher\n${w.cypher}\n\`\`\`\n` : PENDING, dsrc);
  set('story.params', w?.params && typeof w.params === 'object'
    ? Object.entries(w.params).map(([k, v]) => `\`$${k} = ${typeof v === 'string' ? `'${v.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'` : JSON.stringify(v)}\``).join(', ')
    : PENDING, dsrc);

  return { values, problems, docs: Array.isArray(facts.render?.docs) ? facts.render.docs : DEFAULT_DOCS };
}

const SUBSCRIPTION = '$0 (subscription)';

/** The `costNote` every latest line on the set carries (e.g. 'subscription' for the strong tier), else null. */
function billedTo(text, ids) {
  const latest = new Map();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const c = JSON.parse(line);
      if (ids.has(c.qid)) latest.set(c.qid, c);
    } catch {
      // not a result line
    }
  }
  const notes = new Set([...latest.values()].map((c) => c.costNote ?? null));
  return latest.size && notes.size === 1 ? [...notes][0] : null;
}

const listJoin = (xs) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

/** How each walked question ended, on the set: produced a query, hit the step cap, or stopped on an error. */
function outcomes(text, ids) {
  const latest = new Map();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let c;
    try {
      c = JSON.parse(line);
    } catch {
      continue;
    }
    if (c.error !== 'budget' || !latest.has(c.qid)) latest.set(c.qid, c);
  }
  const cs = [...latest.values()].filter((c) => ids.has(c.qid) && c.error !== 'budget');
  const produced = cs.filter((c) => c.cypher);
  const none = cs.filter((c) => !c.cypher);
  const engine = none.filter((c) => /^agent:/.test(c.error ?? ''));
  const llm = none.filter((c) => /^llm:/.test(c.error ?? ''));
  const stepCap = none.filter((c) => !c.error && c.outcome === 'step_cap');
  const other = none.length - engine.length - llm.length - stepCap.length;
  const timeouts = engine.filter((c) => /timed out/i.test(c.error)).length;
  const valueLimit = engine.filter((c) => /single value of/i.test(c.error)).length;
  const otherEngine = engine.length - timeouts - valueLimit;
  const kinds = [
    timeouts && plural(timeouts, 'timeout'),
    valueLimit && plural(valueLimit, 'value-size limit'),
    otherEngine && `${int(otherEngine)} other`,
  ].filter(Boolean);
  let s = `${int(produced.length)} of ${int(cs.length)} produced a query (${int(produced.filter((c) => c.correct).length)} correct); ` +
    `${int(stepCap.length)} hit the step cap; ${int(engine.length)} stopped on an engine error${kinds.length ? ` (${kinds.join(', ')})` : ''}`;
  if (llm.length) s += `; ${int(llm.length)} lost to model API errors`;
  if (other) s += `; ${int(other)} ended without a query`;
  return {
    n: cs.length, stepCap: stepCap.length, engine: engine.length, kinds, text: `${s}.`,
    detail: engine.map((c) => `${c.qid}: ${String(c.error).slice(0, 90)}`).join('\n') || undefined,
  };
}

/** Correct or not, per question on the set (the last line per question wins; budget stops never replace a result). */
function verdicts(text, ids) {
  const latest = new Map();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let c;
    try {
      c = JSON.parse(line);
    } catch {
      continue;
    }
    if (ids.has(c.qid) && (c.error !== 'budget' || !latest.has(c.qid))) latest.set(c.qid, !!c.correct);
  }
  return latest;
}

/** Produced queries that came back wrong; `columns` counts those whose column count differs from the gold's. */
function wrongAnswers(text, ids, goldById) {
  const latest = new Map();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let c;
    try {
      c = JSON.parse(line);
    } catch {
      continue;
    }
    if (ids.has(c.qid) && (c.error !== 'budget' || !latest.has(c.qid))) latest.set(c.qid, c);
  }
  const wrong = [...latest.values()].filter((c) => c.cypher && !c.correct);
  const off = wrong.filter((c) => {
    const g = goldById.get(c.qid);
    return Array.isArray(g?.columns) && Array.isArray(c.columns) && g.columns.length !== c.columns.length;
  });
  return { wrong: wrong.length, columns: off.length, detail: off.map((c) => `${c.qid}: ${c.columns.length} columns, gold ${goldById.get(c.qid).columns.length}`).join('\n') || undefined };
}

/** Two runs question by question: right only in A, only in B, in both, in neither, and the exact McNemar p-value. */
function pairCounts(A, B, ids) {
  let onlyA = 0, onlyB = 0, both = 0, neither = 0;
  for (const q of ids) {
    const a = A.get(q) === true, b = B.get(q) === true;
    if (a && b) both++;
    else if (a) onlyA++;
    else if (b) onlyB++;
    else neither++;
  }
  return { onlyA, onlyB, both, neither, p: mcnemar(onlyA, onlyB) };
}

/** Two-sided exact McNemar test (a binomial test on the discordant pairs). */
function mcnemar(b, c) {
  const n = b + c;
  if (n === 0) return 1;
  let tail = 0;
  let coef = 1;
  for (let k = 0; k <= Math.min(b, c); k++) {
    tail += coef;
    coef = (coef * (n - k)) / (k + 1);
  }
  return Math.min(1, (2 * tail) / 2 ** n);
}

/**
 * The walk against one-shot text2cypher, said plainly whichever way it goes. A walk that trails is "lower than", however
 * small the gap; a lead counts only when the paired test supports it (p < 0.05), otherwise it is "on par with".
 */
const standing = (F, T1, pair) =>
  F.correct < T1.correct ? 'lower than' : F.correct > T1.correct && pair && pair.p < 0.05 ? 'higher than' : 'on par with';

function verdict(F, T1, T2, pair) {
  if (!F || !T1 || !isNum(F.accuracy) || !isNum(T1.accuracy)) return PENDING;
  const st = standing(F, T1, pair);
  const counts = `${pct(F.accuracy)} (${int(F.correct)} of ${int(F.scored)}) vs ${pct(T1.accuracy)} (${int(T1.correct)} of ${int(T1.scored)}) correct`;
  let s = st === 'on par with'
    ? `The walk is on par with one-shot text2cypher on this tier: ${counts}, a difference within run-to-run noise.`
    : `The walk scored ${st} one-shot text2cypher on this tier: ${counts}.`;
  if (pair) s += ` Question by question: Ferrata alone right on ${int(pair.onlyA)}, text2cypher alone on ${int(pair.onlyB)} (exact McNemar p = ${pair.p.toFixed(2)}).`;
  if (T2 && isNum(T2.accuracy)) s += ` Agentic text2cypher: ${pct(T2.accuracy)}.`;
  return s;
}

/** Fills the markers of one document. `stale` lists markers whose text differs from the value; `unknown` bad keys. */
export function renderText(text, values) {
  const stale = [];
  const unknown = [];
  const lineOf = (i) => text.slice(0, i).split('\n').length;
  let seen = 0;
  const out = text.replace(MARKER, (whole, key, have, at) => {
    seen++;
    const v = values.get(key);
    if (!v) {
      unknown.push({ key, line: lineOf(at) });
      return whole;
    }
    if (have !== v.value) stale.push({ key, line: lineOf(at), have, want: v.value });
    return `<!-- num:${key} -->${v.value}<!-- /num -->`;
  });
  const opens = (text.match(/<!-- num:/g) ?? []).length;
  return { text: out, stale, unknown, unclosed: opens - seen };
}

const short = (s) => JSON.stringify(s.length > 80 ? `${s.slice(0, 77)}...` : s);

function main() {
  const { values: args } = parseArgs({
    options: { check: { type: 'boolean' }, final: { type: 'boolean' }, root: { type: 'string' }, show: { type: 'string' } },
  });
  const root = resolve(args.root ?? join(dirname(fileURLToPath(import.meta.url)), '..'));
  const { values, problems, docs } = collect(root);

  if (args.show) {
    const v = values.get(args.show);
    if (!v) {
      console.error(`render-docs: unknown key ${args.show}`);
      return 1;
    }
    console.log(`${args.show} = ${v.value}\nsource: ${v.source}${v.detail ? `\n${v.detail}` : ''}`);
    return 0;
  }

  const rendered = [];
  for (const doc of docs) {
    const p = join(root, doc);
    if (!existsSync(p)) {
      problems.push(`${doc}: missing`);
      continue;
    }
    const before = readFileSync(p, 'utf8');
    const r = renderText(before, values);
    for (const u of r.unknown) problems.push(`${doc}:${u.line} unknown key ${u.key}`);
    if (r.unclosed) problems.push(`${doc}: ${r.unclosed} marker(s) without a closing <!-- /num -->`);
    rendered.push({ doc, p, before, ...r });
  }
  const markers = rendered.flatMap((r) => [...r.text.matchAll(MARKER)].map((m) => ({ doc: r.doc, key: m[1], value: m[2] })));
  const pendingKeys = [...new Set(markers.filter((m) => m.value === PENDING).map((m) => m.key))];

  if (problems.length) {
    for (const x of problems) console.error(`render-docs: ${x}`);
    console.error(args.check || args.final ? 'render-docs: check failed' : 'render-docs: nothing written');
    return 1;
  }
  const stale = rendered.flatMap((r) => r.stale.map((s) => ({ doc: r.doc, ...s })));
  if (args.check || args.final) {
    for (const s of stale) console.error(`render-docs: ${s.doc}:${s.line} ${s.key} is stale: ${short(s.have)} -> ${short(s.want)}`);
    if (stale.length) {
      console.error(`render-docs: ${stale.length} stale marker(s); run \`node scripts/render-docs.mjs\``);
      return 1;
    }
    if (args.final && pendingKeys.length) {
      console.error(`render-docs: ${pendingKeys.length} marker(s) still pending: ${pendingKeys.join(', ')}`);
      return 1;
    }
    console.log(`render-docs: ${markers.length} markers fresh in ${rendered.length} docs (${pendingKeys.length} pending${pendingKeys.length ? `: ${pendingKeys.join(', ')}` : ''})`);
    return 0;
  }
  for (const r of rendered) if (r.text !== r.before) writeFileSync(r.p, r.text);
  console.log(`render-docs: ${stale.length} marker(s) updated, ${markers.length} in ${rendered.length} docs (${pendingKeys.length} pending${pendingKeys.length ? `: ${pendingKeys.join(', ')}` : ''})`);
  return 0;
}

process.exitCode = main();
