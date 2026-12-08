// Writes src/landing/data.json: the numbers the landing hero draws.
//   npx tsx --tsconfig ../../tsconfig.base.json scripts/landing-data.ts   (from apps/web; needs the relate binary)
//
// Two kinds of number, kept apart in the file:
//  - `graph`: whole-graph counts (1,969,309 nodes), queried read-only on the Neo4j Labs demo server on 2026-12-08
//    (design recon, re-checked by jurisdiction code the same day). Copied here, never computed.
//  - `walk`: the hero's walk, run on stores/offshoreleaks-slice through the workbench's own WalkSession, so the hero
//    shows what /app compiles when a visitor repeats the walk (one read-only native open): every frontier size, the compiled Cypher and params exactly as compile() emits them, the answer rows,
//    and PROFILE db hits and wall time. The slice holds every company of MOSSACK FONSECA & CO. (Panama) with its
//    officers, so these counts equal the whole graph's; the script fails if they do not match `graph`.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { compile, loadCatalog, type AnswerSpec, type Pattern } from '@ferrata/core';
import { openNative } from '@ferrata/engine-native';
import { countSpec, specFor, WalkSession } from '../src/walk';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const out = fileURLToPath(new URL('../src/landing/data.json', import.meta.url));
const slicePath = `${root}stores/offshoreleaks-slice`;

const graph = {
  source: 'Neo4j Labs demo server, db offshoreleaks, read-only, 2026-12-08',
  nodes: 1969309,
  rels: 3273524,
  intermediaries: 26768,
  entities: 802817,
  /** Entities by e.jurisdiction (the code), top 20; `name` = e.jurisdiction_description; `note` = what the code means in the data. */
  jurisdictions: [
    { code: 'BAH', name: 'Bahamas', count: 209634 },
    { code: 'BVI', name: 'British Virgin Islands', count: 165428 },
    { code: 'MLT', name: 'Malta', count: 83924 },
    { code: 'KNA', name: 'Saint Kitts and Nevis', count: 70501 },
    {
      code: 'XXX',
      name: 'undetermined',
      count: 53200,
      unknown: true,
      note: 'no jurisdiction recorded: 53,097 “Undetermined”, 103 “Recorded in leaked files as fund” (all Offshore Leaks)',
    },
    { code: 'AW', name: 'Aruba', count: 49050 },
    { code: 'PMA', name: 'Panama', count: 48373 },
    { code: 'BRB', name: 'Barbados', count: 40838 },
    { code: 'SEY', name: 'Seychelles', count: 15580 },
    { code: 'SAM', name: 'Samoa', count: 15013 },
    { code: 'NIUE', name: 'Niue', count: 9611 },
    { code: 'BM', name: 'Bermuda', count: 9450 },
    { code: 'KY', name: 'Cayman Islands', count: 8754 },
    { code: 'COOK', name: 'Cook Islands', count: 4107 },
    { code: 'ANG', name: 'British Anguilla', count: 3253 },
    { code: 'VG', name: 'British Virgin Islands', count: 2284, note: 'the Appleby files code the BVI as VG' },
    { code: 'HK', name: 'Hong Kong', count: 1644 },
    { code: 'IM', name: 'Isle of Man', count: 1494 },
    { code: 'NEV', name: 'Nevada', count: 1260 },
    { code: 'JE', name: 'Jersey', count: 855 },
  ],
  /** Entities outside the 20 drawn: 3,852 with no jurisdiction at all, 4,712 under 60 other codes. */
  elsewhere: { total: 8564, noJurisdiction: 3852, otherCodes: 60 },
  /**
   * Intermediary nodes whose name starts with MOSSACK FONSECA: 37 of them. The top 8 by intermediary_of degree,
   * and the two named exactly MOSSACK FONSECA & CO. (the LIMIT 1 trap: one has 4,364 companies, the other 1).
   */
  namesakeTotal: 37,
  exactNamesakes: [
    { nodeId: 11011863, degree: 4364 },
    { nodeId: 11003557, degree: 1 },
  ],
  namesakes: [
    { nodeId: 23000136, name: 'MOSSACK FONSECA & CO. (BAHAMAS) LIMITED', country: 'Bahamas', degree: 14901 },
    { nodeId: 11011863, name: 'MOSSACK FONSECA & CO.', country: 'Panama', degree: 4364 },
    { nodeId: 11008027, name: 'MOSSACK FONSECA & CO. (SINGAPORE) PTE LTD.', country: 'Singapore', degree: 3888 },
    { nodeId: 11007372, name: 'MOSSACK FONSECA & CO. (GENEVA) S.A.', country: 'Switzerland', degree: 2986 },
    { nodeId: 11011539, name: 'MOSSACK FONSECA & CO. (U.K.) LIMITED', country: 'United Kingdom', degree: 2538 },
    { nodeId: 11009139, name: 'MOSSACK FONSECA & CO. (PERU) CORP.', country: 'Peru', degree: 2055 },
    { nodeId: 11012118, name: 'MOSSACK FONSECA & CO. CZ, S.R.O', country: 'Czech Republic', degree: 1550 },
    { nodeId: 11011916, name: 'MOSSACK FONSECA & CO. (THAILAND) LTD.', country: 'Thailand', degree: 736 },
  ],
  question: 'Who holds the shares in Mossack Fonseca’s BVI shelf companies?',
};

const MF = 11011863;
const JUR = 'BVI';
const STATUS = 'Shelf company';

const fail = (msg: string): never => {
  throw new Error(msg);
};
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
const same = (a: unknown, b: unknown, what: string) => {
  if (JSON.stringify(a) !== JSON.stringify(b)) fail(`${what}: slice ${JSON.stringify(a)} != graph ${JSON.stringify(b)}`);
};

process.env.RELATE_TELEMETRY = '0';
const engine = openNative(slicePath, { readOnly: true });
try {
  const catalog = (await loadCatalog(engine)) ?? fail('the slice has no catalog');
  // The slice's own description (the workbench banner reads the same numbers): data nodes, not catalog nodes.
  const sliceInfo = JSON.parse(readFileSync(`${slicePath}/slice.json`, 'utf8')) as { rels: number; slice: { counts: { total: number } } };
  const intermediaries = catalog.labels.find((l) => l.name === 'Intermediary')?.count ?? 0;
  same(intermediaries, graph.intermediaries, 'Intermediary nodes');

  // The walk, through the workbench's own WalkSession (the code path /app runs when a visitor repeats it).
  const s = new WalkSession({ engine, catalog, remote: null }, graph.question);
  const ok = (r: { ok: boolean; refusal?: { message: string } }, what: string) => {
    if (!r.ok) fail(`${what} refused: ${r.refusal?.message}`);
  };
  const size = () => s.menu?.at.size ?? fail('no menu');

  // The namesake menu. The slice holds every Intermediary, so the names are the whole graph's (degrees are not:
  // the slice keeps only some of their companies, hence `graph.namesakes`).
  const named = (
    await engine.query(`MATCH (i:Intermediary) WHERE i.name STARTS WITH $p RETURN i.node_id AS id, i.name AS name ORDER BY id`, { p: 'MOSSACK FONSECA' })
  ).rows.map((r) => ({ nodeId: Number(r.id), name: String(r.name) }));
  same(named.length, graph.namesakeTotal, 'Intermediary nodes named MOSSACK FONSECA…');
  same(
    named.filter((n) => n.name === 'MOSSACK FONSECA & CO.').map((n) => n.nodeId).sort(),
    graph.exactNamesakes.map((n) => n.nodeId).sort(),
    'nodes named exactly MOSSACK FONSECA & CO.',
  );
  for (const n of graph.namesakes) if (!named.some((m) => m.nodeId === n.nodeId && m.name === n.name)) fail(`namesake ${n.nodeId} not on the slice`);

  const found = await s.find('MOSSACK FONSECA & CO.', 'Intermediary', 12);
  if (!found.ok) fail(`find refused: ${found.refusal.message}`);
  const hits = found.ok ? found.hits.filter((h) => h.name === 'MOSSACK FONSECA & CO.') : [];
  const mfHit = hits.find((h) => h.nodeId === MF) ?? fail('find did not return MOSSACK FONSECA & CO. (Panama)');
  ok(await s.pick(mfHit), 'pick');
  // pick = start Intermediary, filter name (the namesakes), then pin a value only the Panama node holds.
  const pickSizes = s.frames.map((f) => f.menu.at.size);
  const pin = s.pattern!.anchor.filters.map((f) => ({ key: f.key, value: f.value }));
  same(size(), 1, 'after the pick');
  const atMf = s.menu!;
  const edge = atMf.hops.find((h) => h.type === 'intermediary_of' && h.dir === 'out' && h.label === 'Entity') ?? fail('no intermediary_of hop at MF');
  same(edge.edges, 4364, 'MF intermediary_of → Entity edges');
  same(atMf.hops.length, 1, 'MF edge menu size (only intermediary_of)');
  // A guessed hop, refused in place (the walk does not move).
  const refusedHop = await s.step('hop', { type: 'INCORPORATED_IN', dir: 'out', label: 'Jurisdiction' });
  if (refusedHop.ok) fail('INCORPORATED_IN was accepted');
  same(size(), 1, 'after the refused hop');

  ok(await s.step('hop', { type: 'intermediary_of', dir: 'out', label: 'Entity' }), 'hop intermediary_of');
  const atEntities = size();
  const pEntities: Pattern = structuredClone(s.pattern!);
  const byJur = (
    await engine.query(
      `MATCH (i:Intermediary)-[:intermediary_of]->(e:Entity) WHERE i.node_id = $mf RETURN e.jurisdiction AS v, count(*) AS n ORDER BY n DESC, v`,
      { mf: MF },
    )
  ).rows.map((r) => ({ value: String(r.v), count: Number(r.n) }));
  // A guessed value, refused with the real one.
  const refusedValue = await s.step('filter', { key: 'jurisdiction', op: '=', value: 'British Virgin Islands' });
  if (refusedValue.ok) fail("'British Virgin Islands' was accepted");

  ok(await s.step('filter', { key: 'jurisdiction', op: '=', value: JUR }), 'filter jurisdiction');
  const atBvi = size();
  const byStatus = (
    await engine.query(
      `MATCH (i:Intermediary)-[:intermediary_of]->(e:Entity) WHERE i.node_id = $mf AND e.jurisdiction = $j RETURN e.status AS v, count(*) AS n ORDER BY n DESC, v`,
      { mf: MF, j: JUR },
    )
  ).rows.map((r) => ({ value: String(r.v), count: Number(r.n) }));

  ok(await s.step('filter', { key: 'status', op: '=', value: STATUS }), 'filter status');
  const atShelf = size();
  const shelfHops = s.menu!.hops.map((h) => ({ type: h.type, dir: h.dir, label: h.label, nodes: h.nodes }));
  const officerHop = s.menu!.hops.find((h) => h.type === 'officer_of' && h.dir === 'in' && h.label === 'Officer') ?? fail('no officer_of hop');
  const links = (
    await engine.query(
      `MATCH (i:Intermediary)-[:intermediary_of]->(e:Entity)<-[r:officer_of]-(:Officer) WHERE i.node_id = $mf AND e.jurisdiction = $j AND e.status = $s RETURN r.link AS v, count(*) AS n ORDER BY n DESC`,
      { mf: MF, j: JUR, s: STATUS },
    )
  ).rows.map((r) => ({ value: String(r.v), count: Number(r.n) }));

  ok(await s.step('hop', { type: 'officer_of', dir: 'in', label: 'Officer' }), 'hop officer_of');
  const atOfficers = size();
  const pattern: Pattern = s.pattern!;

  // The answer: the workbench's "group" shape (Officer names with how many of these companies each holds).
  const spec: AnswerSpec = specFor('group', pattern, catalog);
  const shown = s.compiled(spec) ?? fail('nothing compiled');
  const answered = await s.step('answer', spec);
  ok(answered, 'answer');
  const result = s.answer ?? fail('no answer');
  const direct = compile(pattern, spec);
  same(direct.cypher, result.cypher, 'compile() vs the cursor answer');
  same(shown.cypher, result.cypher, 'the live panel vs the answer');
  same(direct.params, result.params, 'params');

  // PROFILE: db hits are fixed; wall time is the median of 7 warm runs.
  const profile = async (cy: string, params: Record<string, unknown>) => {
    await engine.profile!(cy, params);
    const runs = [];
    for (let i = 0; i < 7; i++) runs.push(await engine.profile!(cy, params));
    return { dbHits: runs[0]!.dbHits, ms: Math.round(median(runs.map((r) => r.ms)) * 10) / 10, rows: runs[0]!.rows };
  };
  const prof = await profile(result.cypher, result.params);
  const officers = prof.rows.map((r) => ({ name: String(r[result.columns[0]!]), companies: Number(r[result.columns[1]!]) }));
  same(officers, [
    { name: 'FIRST SHAREHOLDERS LIMITED', companies: 363 },
    { name: 'CUSTODIAN LTD.', companies: 5 },
    { name: 'CONSTANT LTD.', companies: 1 },
  ], 'officer answer');
  const covered = Number(
    (
      await engine.query(
        `MATCH (i:Intermediary)-[:intermediary_of]->(e:Entity) WHERE i.node_id = $mf AND e.jurisdiction = $j AND e.status = $s AND EXISTS { (e)<-[:officer_of]-(:Officer) } RETURN count(e) AS n`,
        { mf: MF, j: JUR, s: STATUS },
      )
    ).rows[0]!.n,
  );

  // Forks: the same walk stopped at another jurisdiction, answered with the workbench's default count.
  const forks = [];
  for (const j of byJur) {
    const p: Pattern = structuredClone(pEntities);
    p.hops[0]!.target.filters = [{ key: 'jurisdiction', op: '=', value: j.value }];
    const q = compile(p, countSpec(p));
    const pr = await profile(q.cypher, q.params);
    const n = Number(Object.values(pr.rows[0] ?? {})[0]);
    same(n, j.count, `fork ${j.value}`);
    forks.push({ code: j.value, count: n, pattern: p, cypher: q.cypher, params: q.params, profile: { dbHits: pr.dbHits, ms: pr.ms } });
  }

  const data = {
    _about:
      'Generated by apps/web/scripts/landing-data.ts. graph = whole-graph counts from the Neo4j Labs demo server (2026-12-08). walk = the hero walk run on stores/offshoreleaks-slice through the workbench’s WalkSession (Ferrata’s Cursor), native engine, read-only; cypher/params exactly as compile() emits them.',
    graph,
    slice: { nodes: sliceInfo.slice.counts.total, rels: sliceInfo.rels },
    walk: {
      question: graph.question,
      /** find('MOSSACK FONSECA & CO.') on the slice: the exact namesakes, best-connected first (slice degrees). */
      exact: hits.map((h) => ({ nodeId: h.nodeId, name: h.name, degree: h.degree })),
      /** The pick's own frames: start Intermediary, name filter (the exact namesakes), the pin. */
      pickSizes,
      pin,
      sizes: [graph.intermediaries, 1, atEntities, atBvi, atShelf, atOfficers],
      mfEdge: { type: edge.type, dir: edge.dir, label: edge.label, edges: edge.edges },
      jurisdictions: byJur,
      statuses: byStatus,
      refusals: {
        hop: refusedHop.ok ? null : { code: refusedHop.refusal.code, message: refusedHop.refusal.message },
        value: refusedValue.ok ? null : { code: refusedValue.refusal.code, message: refusedValue.refusal.message },
      },
      shelfHops,
      officerHop: { type: officerHop.type, dir: officerHop.dir, label: officerHop.label, nodes: officerHop.nodes, edges: officerHop.edges, companiesCovered: covered },
      links,
      pattern,
      spec,
      cypher: result.cypher,
      params: result.params,
      columns: result.columns,
      officers,
      profile: { dbHits: prof.dbHits, ms: prof.ms, runs: 7, engine: 'Relate 1.5.0 native, read-only', store: 'offshoreleaks-slice' },
      forks,
    },
  };
  writeFileSync(out, JSON.stringify(data, null, 1) + '\n');
  console.log(JSON.stringify({ sizes: data.walk.sizes, officers, profile: data.walk.profile, covered, links, exact: data.walk.exact }, null, 1));
  console.log(result.cypher);
  console.log(JSON.stringify(result.params));
} finally {
  await engine.close();
}
