import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { initSync } from '@relate/relate-wasm';
import { buildCatalog, Cursor, loadCatalog, recordWalk, writeCatalog, type Engine } from '@ferrata/core';
import { openFixture } from '../../core/test/fixture/open';
import { bootSeed, createHost, type FromWorker } from '../src/worker';
import { encodeSeed, exportSeedParts, openWasm, planRefusal, QueryTimeoutError, writeRefusal, type BootProgress, type SeedManifest, type WorkerLike } from '../src/index';

const require = createRequire(import.meta.url);
const BS = String.fromCharCode(92);
const NEL = String.fromCharCode(0x85);
const dirs: string[] = [];
let fixture: Engine;
let seedUrl: string;
let manifest: SeedManifest;
const readBytes = async (url: string) => new Uint8Array(readFileSync(fileURLToPath(url)));

/** Every data node of the fixture, by label. */
async function wholeFixture(e: Engine): Promise<Map<string, number[]>> {
  const r = await e.query('MATCH (n) WHERE n.node_id IS NOT NULL RETURN labels(n)[0] AS l, n.node_id AS id');
  const sel = new Map<string, number[]>();
  for (const row of r.rows) (sel.get(String(row.l)) ?? sel.set(String(row.l), []).get(String(row.l))!).push(Number(row.id));
  return sel;
}

function writeSeed(parts: Awaited<ReturnType<typeof exportSeedParts>>): { url: string; manifest: SeedManifest } {
  const enc = encodeSeed(parts, (s) => gzipSync(s), { fileRows: 10 });
  const dir = mkdtempSync(join(tmpdir(), 'ferrata-seed-'));
  dirs.push(dir);
  for (const f of enc.files) writeFileSync(join(dir, f.path), f.data);
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(enc.manifest));
  return { url: pathToFileURL(dir + '/').href, manifest: enc.manifest };
}

beforeAll(async () => {
  initSync({ module: readFileSync(require.resolve('@relate/relate-wasm/relate_bg.wasm')) });
  fixture = await openFixture();
  ({ url: seedUrl, manifest } = writeSeed(await exportSeedParts(fixture, await wholeFixture(fixture))));
});
afterAll(async () => {
  await fixture.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const canonicalCount = async (engine: Engine) => {
  const c = new Cursor(engine, (await loadCatalog(engine)) ?? (await buildCatalog(engine)));
  const f = await c.find('MOSSACK FONSECA & CO.');
  if (!f.ok) throw new Error(f.refusal.message);
  const panama = f.hits.find((h) => h.props.countries === 'Panama')!;
  for (const step of [
    () => c.focus(panama.nodeId),
    () => c.hop('intermediary_of', 'out'),
    () => c.filter('jurisdiction', '=', 'BVI'),
    () => c.filter('status', '=', 'Shelf company'),
  ]) {
    const r = await step();
    if (!r.ok) throw new Error(r.refusal.message);
  }
  const a = await c.answer({ return: [{ v: 'e1', agg: 'count' }] });
  if (!a.ok) throw new Error(a.refusal.message);
  return Number(Object.values(a.result.rows[0] ?? {})[0]);
};

describe('write guard', () => {
  it('sees writes through comments, quoted names and odd spacing', () => {
    for (const cypher of [
      'CALL/**/db.create.setNodeVectorProperty',
      "CALL/*x*/db.create.setNodeVectorProperty(n, 'k', [1.0])",
      'call\n// c\n db.create.x',
      'CALL `db`.`create`.setNodeVectorProperty',
      'CALL db . create . x',
      'MATCH (n) /* c */ DETACH/**/DELETE n',
      'LOAD/**/CSV FROM $u AS r RETURN r',
      'MATCH (n) WITH n RETURN db.create.x(n)',
      'CALL dbms.setConfigValue',
      'CALL db.index.fulltext.createNodeIndex',
      'MATCH (`n`) DELETE`n`',
      'MATCH (`n`) SET`n`.x = 1',
      'MATCH (`n`) REMOVE`n`.x',
      'MATCH (`n`) DETACH DELETE`n`',
      'MATCH (n)SET n.x = 1',
      // A // comment ends at \r, \r\n, U+2028 and U+2029 too: what follows is a clause.
      'MATCH (n) // x\rDELETE n',
      'MATCH (n) // x\r\nDELETE n',
      'MATCH (n) // x\u2028DELETE n',
      'MATCH (n) // x\u2029DELETE n',
      "CALL apoc.periodic.iterate('MATCH (n) RETURN n', 'DETACH DELETE n', {})",
      'CALL apoc.refactor.mergeNodes([a, b])',
      "CALL apoc.cypher.runWrite('CREATE (n)', {})",
      'CALL apoc.do.when(true, $q, $q, {})',
      'CALL dbms.components()',
      // GQL writes that Relate 1.5 runs.
      'INSERT (:X {a: 1})',
      'INSERT (n:X) RETURN n',
      'MATCH (a) INSERT (a)-[:R]->(:Y)',
      'CALL () { INSERT (:Q) }',
      'CALL { INSERT (:Q) } RETURN 1 AS r',
      'FOR x IN [1, 2] INSERT (:F {v: x})',
      'ALTER CURRENT GRAPH TYPE ADD {(p:Person => {name :: STRING})}',
      // A backslash escapes a line break in a string, so the comment opener is inside the literal.
      "MATCH (n) WITH n, '\\\n/*' AS s DETACH DELETE n",
      // An unclosed string or comment hides nothing that follows it.
      'MATCH (n) RETURN 1 /* DETACH DELETE n',
      "MATCH (n) RETURN 'x DETACH DELETE n",
      'MATCH (n) RETURN `x DETACH DELETE n',
    ]) {
      expect(writeRefusal(cypher), cypher).not.toBeNull();
    }
  });

  it('reads a long unclosed string or comment, or a long dotted chain, in linear time', () => {
    // [input, refused?]: an unclosed string keeps its backslashes outside a string, so those are refused.
    const cases: [string, boolean][] = [
      ['/* ', false],
      ["'" + BS, true],
      ['"' + BS, true],
      ['`a``', false],
      ['a . ', false],
    ];
    for (const [unit, refused] of cases) {
      const cypher = 'MATCH (n) RETURN ' + unit.repeat(Math.ceil(120_000 / unit.length)) + 'a';
      const t = performance.now();
      const r = writeRefusal(cypher);
      expect(performance.now() - t, unit).toBeLessThan(100);
      expect(r === null, unit).toBe(!refused);
    }
    // The shape that was quadratic over spaced dot chains (10 s before).
    const chain = 'MATCH (n) RETURN ' + 'a . '.repeat(25000) + 'a';
    const t = performance.now();
    expect(writeRefusal(chain)).toBeNull();
    expect(performance.now() - t).toBeLessThan(100);
  });

  it('refuses keywords spelled with \\u escapes, quoted dotted procedure names and NEL between name segments', () => {
    const u = (hex: string) => BS + 'u' + hex;
    for (const cypher of [
      // Relate decodes \uXXXX outside strings: S is 0053, I 0049, C 0043, M 004D, R 0052, D 0044, A 0041, L 004C.
      `MATCH (n) ${u('0053')}ET n.x = 42`,
      `${u('0049')}NSERT (:X)`,
      `${u('0043')}REATE (:X)`,
      `${u('004D')}ERGE (:X)`,
      `MATCH (n) ${u('0052')}EMOVE n.name`,
      `MATCH (n) DETACH ${u('0044')}ELETE n`,
      `${u('0041')}LTER CURRENT GRAPH TYPE ADD {(p:P => {name :: STRING})}`,
      `${u('004C')}OAD CSV FROM 'file:///x' AS r RETURN r`,
      `MATCH (n) SET n.${u('0078')} = 1`,
      "MATCH (n) CALL `apoc.create.addLabels`(n, ['Pwn']) YIELD node RETURN node",
      "MATCH (a), (b) CALL `apoc.merge.relationship`(a, 'T', {}, {}, b, {}) YIELD rel RETURN rel",
      "MATCH (n) CALL `db.create.setNodeVectorProperty`(n, 'v', [1.0])",
      `MATCH (n) CALL apoc${NEL}.create.addLabels(n, ['P']) YIELD node RETURN node`,
      `MATCH (n) CALL apoc.${NEL}create${NEL}.addLabels(n, ['P']) YIELD node RETURN node`,
      `${NEL}CREATE (:X)`,
    ]) {
      expect(writeRefusal(cypher), cypher).not.toBeNull();
    }
    // Escapes inside strings are literal text.
    expect(writeRefusal(`MATCH (n) WHERE n.name = '${u('0053')}ET' RETURN n`)).toBeNull();
  });

  it('a plan passes when Relate classes it a read of the store graph and every procedure it calls is read-only', () => {
    const read = { queryType: 'r', procedures: [] as string[], namespace: 'neo4j', operators: ['ProduceResults', 'AllNodesScan'] };
    expect(planRefusal(read)).toBeNull();
    expect(planRefusal({ ...read, procedures: ['db.labels', 'db.index.vector.queryNodes'], operators: ['ProcedureCall'] })).toBeNull();
    expect(planRefusal({ ...read, operators: ['ProduceResults', 'AllNodesScan', 'Use'] })).toBeNull();
    for (const queryType of ['w', 'rw', 's', '']) expect(planRefusal({ ...read, queryType }), queryType).toMatch(/refused/);
    for (const p of ['dbms.listConfig', 'db.awaitIndexes', 'tx.setMetaData', 'db.createLabel', 'DB.LABELS']) {
      expect(planRefusal({ ...read, procedures: ['db.labels', p] }), p).toMatch(new RegExp(`procedure ${p.replace(/\./g, '\\.')} is refused`));
    }
    // SHOW and TERMINATE plan as a Catalog operator; USE system moves the statement off the store's graph.
    expect(planRefusal({ ...read, operators: ['Catalog'] })).toMatch(/administration or catalog/);
    expect(planRefusal({ ...read, namespace: 'system', operators: ['Catalog', 'Use'] })).toMatch(/"system" graph/);
  });

  it('the text guard checks procedures inside COUNT, COLLECT and EXISTS, and refuses SHOW, TERMINATE and USE of another graph', () => {
    for (const cypher of [
      'RETURN COLLECT { CALL tx.getMetaData() YIELD metadata RETURN metadata } AS c',
      'RETURN COLLECT { CALL tx.setMetaData({a: 1}) RETURN 1 AS x } AS c',
      'RETURN COUNT { CALL db.awaitIndexes() } AS c',
      'MATCH (n) WHERE EXISTS { CALL db.awaitIndexes() } RETURN n',
      "RETURN COUNT { CALL db.createLabel('Hid') } AS c",
      'RETURN COLLECT { CALL dbms.listConfig() YIELD name RETURN name } AS c',
      'RETURN CASE WHEN true THEN COUNT { CALL tx.setMetaData({b: 2}) } END AS c',
      "TERMINATE TRANSACTIONS 'x'",
      'SHOW TRANSACTIONS',
      'SHOW SETTINGS',
      '/* c */ show settings',
      'CYPHER 25 SHOW PROCEDURES',
      'USE system SHOW DATABASES',
      'USE system MATCH (n) RETURN n',
      'USE `system` MATCH (n) RETURN n',
    ]) {
      expect(writeRefusal(cypher), cypher).not.toBeNull();
    }
    for (const cypher of [
      'RETURN COLLECT { CALL db.labels() YIELD label RETURN label } AS c',
      'MATCH (n) WHERE EXISTS { CALL db.labels() YIELD label RETURN label } RETURN count(n) AS c',
      'USE neo4j MATCH (n) RETURN count(n) AS c',
      'SHOW INDEXES YIELD name RETURN name',
      'SHOW RANGE INDEXES',
      'MATCH (n) WHERE n.status = $show RETURN n.show AS s, n:Show AS t, n.uses AS uses',
      'MATCH (n) CALL (n) { MATCH (n)--(m) RETURN count(m) AS k } RETURN k',
    ]) {
      expect(writeRefusal(cypher), cypher).toBeNull();
    }
  });

  it('lets reads through, write words in literals, names and comments included', () => {
    for (const cypher of [
      "MATCH (n:`Entity`) WHERE n.`name` = 'CREATE (x)' RETURN n.`status` AS s",
      'MATCH (n) // CREATE (x)\nRETURN count(n) AS c',
      'MATCH (n) /* DELETE n */ RETURN n.set AS s',
      'CALL db.labels() YIELD label RETURN label',
      'CALL db.schema.nodeTypeProperties() YIELD nodeType RETURN nodeType',
      'MATCH (a:Address) RETURN a.address AS address, count(*) AS settings',
      'MATCH (n) RETURN n.`settings` AS s, n.`set` AS t, n.`delete` AS d',
      'MATCH (n:`Set`) RETURN n AS `delete`',
      'MATCH (n) // x DELETE n\nRETURN n',
      'MATCH (n) // x DELETE n',
      'MATCH (n)-[r:`CREATE`]->(m) RETURN m.`merge` AS x',
      "MATCH (n) WHERE n.name STARTS WITH \"LOAD CSV\" RETURN n",
      "MATCH (n) WHERE n.name = 'O\\'BRIEN /* INSERT' RETURN n.insert AS i, n.`alter` AS a",
      "MATCH (n) WHERE n.name = '\\\nDELETE' RETURN n",
    ]) {
      expect(writeRefusal(cypher), cypher).toBeNull();
    }
  });
});

describe('wasm engine', () => {
  it('wasm engine loads seed and finds namesakes', async () => {
    const progress: BootProgress[] = [];
    const { engine, info } = await bootSeed({ seedUrl, readBytes, onProgress: (p) => progress.push(p) });
    expect(engine.kind).toBe('wasm');
    expect(engine.readOnly).toBe(true);
    // A seed without a catalog gets one built in the worker.
    expect(info).toMatchObject({ nodes: manifest.nodes, rels: manifest.rels, catalog: 'built' });
    expect(manifest.nodes).toBe(Number((await fixture.query('MATCH (n) RETURN count(n) AS c')).rows[0]!.c));
    expect([...new Set(progress.map((p) => p.phase))]).toEqual(['manifest', 'nodes', 'rels', 'indexes', 'catalog', 'ready']);
    expect(progress.filter((p) => p.phase === 'nodes').at(-1)).toEqual({ phase: 'nodes', loaded: manifest.nodes, total: manifest.nodes });
    expect(progress.filter((p) => p.phase === 'rels').at(-1)).toEqual({ phase: 'rels', loaded: manifest.rels, total: manifest.rels });

    const cat = await loadCatalog(engine);
    expect(cat?.labels).toEqual((await buildCatalog(fixture)).labels);
    const r = await new Cursor(engine, cat!).find('MOSSACK FONSECA & CO.');
    if (!r.ok) throw new Error(r.refusal.message);
    expect(r.hits.map((h) => h.nodeId)).toEqual([3001, 3002]);
    expect(r.hits.map((h) => h.degree)).toEqual([8, 2]);
    await engine.close();
  });

  it('answers the canonical walk as the native fixture does', async () => {
    const { engine } = await bootSeed({ seedUrl, readBytes });
    expect(await canonicalCount(engine)).toBe(3);
    expect(await canonicalCount(fixture)).toBe(3);
    const p = await engine.profile!('MATCH (e:Entity) RETURN count(e) AS c');
    expect(p.rows).toEqual([{ c: 10 }]);
    expect(p.dbHits).toBeGreaterThan(0);
    await engine.close();
  });

  it('refuses writes once loaded', async () => {
    const { engine } = await bootSeed({ seedUrl, readBytes });
    await expect(engine.query('CREATE (:Entity {node_id: 1})')).rejects.toThrow(/read-only/);
    await expect(engine.query("MATCH (n:Entity) WHERE n.name = 'x' DETACH DELETE n")).rejects.toThrow(/read-only/);
    await expect(engine.query('/* c */ CREATE (:Entity)')).rejects.toThrow(/read-only/);
    await expect(engine.query('CALL { CREATE (:Entity) } RETURN 1')).rejects.toThrow(/read-only/);
    await expect(engine.query("LOAD CSV FROM 'file:///etc/passwd' AS r RETURN r")).rejects.toThrow(/LOAD CSV/);
    await expect(engine.query('CALL db.create.setNodeVectorProperty')).rejects.toThrow(/read-only/);
    await expect(engine.query('CALL/**/db.create.setNodeVectorProperty')).rejects.toThrow(/read-only/);
    await expect(engine.query('MATCH (`n`:Entity) DETACH DELETE`n`')).rejects.toThrow(/read-only/);
    await expect(engine.query('MATCH (`n`:Entity) SET`n`.x = 1')).rejects.toThrow(/read-only/);
    // A quoted key that is a write word is a property.
    expect((await engine.query('MATCH (n:Entity {node_id: 1001}) RETURN n.`set` AS s, n.`name` AS name')).rows).toHaveLength(1);
    // A write keyword inside a string literal is only a value.
    expect((await engine.query('MATCH (n:Entity) WHERE n.name = $n RETURN count(n) AS c', { n: 'CREATE' })).rows).toEqual([{ c: 0 }]);
    await engine.close();
  });

  it('seed export is deterministic and keeps the walk ledger', async () => {
    const e = await openFixture();
    const emb = new Float32Array(384).map((_, i) => (i % 7) / 7);
    await recordWalk(
      e,
      {
        goal: 'shelf companies of Mossack', method: 'human', outcome: 'answered', ms: 12, usd: 0,
        steps: [{ i: 0, op: 'find', args: { text: 'MOSSACK' }, ok: true, frontier: 2, menuSize: 10, sawNodeIds: [3001, 3002], ms: 3 }],
        pattern: { anchor: { v: 'i0', label: 'Intermediary', filters: [], nodeId: 3001 }, hops: [] },
        answerNodeIds: [1001, 1002],
      },
      emb,
    );
    // Only Mossack's own neighbourhood is selected; the ledger brings in what it saw (3002) and answered with.
    const sel = new Map([['Intermediary', [3001]], ['Entity', [1001]]]);
    const a = await exportSeedParts(e, sel, { ledger: true });
    const b = await exportSeedParts(e, sel, { ledger: true });
    const ea = encodeSeed(a, (s) => gzipSync(s));
    const eb = encodeSeed(b, (s) => gzipSync(s));
    expect(eb.manifest).toEqual(ea.manifest);
    expect(eb.files.map((f) => Buffer.from(f.data).toString('base64'))).toEqual(ea.files.map((f) => Buffer.from(f.data).toString('base64')));
    expect(ea.manifest.labels).toEqual({ Entity: 2, Intermediary: 2, Route: 1, Step: 1, Walk: 1 });
    expect(ea.manifest.relTypes).toMatchObject({ ANSWERED_WITH: 2, FOLLOWED: 1, SAW: 2, STEP: 1, intermediary_of: 2, same_name_as: 1 });

    const { url } = writeSeed(a);
    const { engine } = await bootSeed({ seedUrl: url + 'manifest.json', readBytes });
    const saw = await engine.query('MATCH (w:Walk)-[:STEP]->(:Step)-[:SAW]->(i:Intermediary) RETURN w.goal AS g, i.node_id AS id ORDER BY id');
    expect(saw.rows).toEqual([{ g: 'shelf companies of Mossack', id: 3001 }, { g: 'shelf companies of Mossack', id: 3002 }]);
    const route = await engine.query('MATCH (:Walk)-[:FOLLOWED]->(r:Route) RETURN r.goalEmbedding AS v, r.uses AS u');
    expect((route.rows[0]!.v as { values: number[] }).values).toHaveLength(384);
    const walk = await engine.query('MATCH (w:Walk) RETURN w.usd AS usd, w.ms AS ms');
    expect(walk.rows).toEqual([{ usd: 0, ms: 12 }]);
    const keys = await engine.query("CALL db.schema.nodeTypeProperties() YIELD propertyName WHERE propertyName = '_sid' RETURN count(*) AS c");
    expect(keys.rows).toEqual([{ c: 0 }]);
    await engine.close();
    await e.close();
  });

  it('keeps nodes with two labels, selected under either', async () => {
    const e = await openFixture();
    await e.query("CREATE (:Intermediary:Officer {node_id: 9001, name: 'DUAL ROLE LTD.'})");
    await e.query('MATCH (d {node_id: 9001}), (x:Entity {node_id: 1001}) CREATE (d)-[:officer_of {link: $l}]->(x), (d)-[:intermediary_of]->(x)', { l: 'director of' });
    await e.query('MATCH (d {node_id: 9001}), (i:Intermediary {node_id: 3001}) CREATE (i)-[:similar]->(d)');
    // Under both labels at once, as a slice that adds every Intermediary and an officer neighbourhood would.
    const sel = new Map([['Officer', [9001]], ['Intermediary', [3001, 9001]], ['Entity', [1001]]]);
    const parts = await exportSeedParts(e, sel);
    expect(parts.nodes.map((n) => [n.label, n.labels ?? null, n.rows.length])).toEqual([
      ['Entity', null, 1],
      ['Intermediary', null, 1],
      ['Intermediary', ['Intermediary', 'Officer'], 1],
    ]);
    const { url, manifest: m } = writeSeed(parts);
    expect(m.nodes).toBe(3);
    expect(m.labels).toEqual({ Entity: 1, Intermediary: 2, Officer: 1 });
    const { engine } = await bootSeed({ seedUrl: url, readBytes });
    const r = await engine.query(
      'MATCH (d:Officer {node_id: 9001}) RETURN labels(d) AS ls, COUNT { (d)-[:officer_of]->() } AS o, COUNT { (d)-[:intermediary_of]->() } AS i, COUNT { (d)<-[:similar]-() } AS s',
    );
    expect(r.rows).toEqual([{ ls: ['Intermediary', 'Officer'], o: 1, i: 1, s: 1 }]);
    await engine.close();
    await e.close();
  });

  it('a seed with its catalog boots without building one', async () => {
    const e = await openFixture();
    const cat = await buildCatalog(e);
    await writeCatalog(e, cat);
    const data = await exportSeedParts(e, await wholeFixture(e));
    const catalog = await exportSeedParts(e, new Map(), { catalog: true });
    expect(catalog.nodes.map((n) => n.label).sort()).toEqual(['FLabel', 'FProp', 'FRelType', 'FerrataCatalog']);
    const { url, manifest: m } = writeSeed({ nodes: [...data.nodes, ...catalog.nodes], rels: [...data.rels, ...catalog.rels], cut: 0 });
    expect(m.catalog).toBe(true);
    const { engine, info } = await bootSeed({ seedUrl: url, readBytes });
    expect(info.catalog).toBe('seed');
    expect(await loadCatalog(engine)).toEqual(cat);
    // The children came along: one FLabel per label, under the catalog node.
    expect((await engine.query('MATCH (:FerrataCatalog)-[:HAS]->(l:FLabel) RETURN count(l) AS c')).rows).toEqual([{ c: cat.labels.length }]);
    // Range indexes, no fulltext index.
    const idx = (await engine.query('SHOW INDEXES YIELD name, type RETURN name, type')).rows;
    expect(idx.some((r) => r.name === 'ferrata_entity_node_id')).toBe(true);
    expect(idx.some((r) => r.name === 'ferrata_entity_name')).toBe(true);
    expect(idx.some((r) => r.type === 'FULLTEXT')).toBe(false);
    // The worker leaves the name indexes until after 'ready'.
    const later = await bootSeed({ seedUrl: url, readBytes, deferNameIndexes: true });
    const names = async () => (await later.engine.query('SHOW INDEXES YIELD name RETURN name')).rows.filter((r) => /_name$/.test(String(r.name))).length;
    expect(later.info.nameIndexes).toBe('deferred');
    expect(await names()).toBe(0);
    await later.afterReady();
    expect(await names()).toBeGreaterThan(0);
    await later.engine.close();
    expect(await canonicalCount(engine)).toBe(3);
    await engine.close();
    await e.close();
  });

  it('worker host answers queries and reports errors', async () => {
    const out: FromWorker[] = [];
    const host = createHost((m) => out.push(m), { initWasm: async () => undefined, readBytes });
    await host({ type: 'query', id: 1, cypher: 'RETURN 1 AS n' });
    expect(out.pop()).toMatchObject({ type: 'error', id: 1, error: expect.stringMatching(/not ready/) });
    await host({ type: 'open', seedUrl });
    expect(out.filter((m) => m.type === 'progress').length).toBeGreaterThan(0);
    expect(out.at(-1)).toMatchObject({ type: 'ready', info: { nodes: manifest.nodes } });
    await host({ type: 'query', id: 2, cypher: 'MATCH (n:Intermediary) RETURN count(n) AS c' });
    expect(out.at(-1)).toEqual({ type: 'result', id: 2, columns: ['c'], rows: [{ c: 3 }] });
    await host({ type: 'query', id: 3, cypher: 'MATCH (n RETURN n' });
    expect(out.at(-1)).toMatchObject({ type: 'error', id: 3, trap: false });
    await host({ type: 'query', id: 4, cypher: 'RETURN 2 AS n' });
    expect(out.at(-1)).toMatchObject({ type: 'result', id: 4, rows: [{ n: 2 }] });
  });
});

/** A worker that boots at once and answers queries through `answer` (or never, when it returns undefined). */
function fakeWorkers(answer: (gen: number, cypher: string) => FromWorker | undefined, boots: (gen: number) => boolean = () => true) {
  const made: { terminated: boolean }[] = [];
  const spawn = (): WorkerLike => {
    const gen = made.length;
    const state = { terminated: false };
    made.push(state);
    const w: WorkerLike = {
      onmessage: null,
      onerror: null,
      terminate: () => {
        state.terminated = true;
      },
      postMessage: (m) => {
        setTimeout(() => {
          if (state.terminated) return;
          if (m.type === 'open') {
            if (boots(gen)) w.onmessage?.({ data: { type: 'ready', info: { nodes: 1, rels: 0, source: null, banner: null, catalog: 'seed', loadMs: 0, indexMs: 0, catalogMs: 0, nameIndexes: 'built' } } });
          }
          else if (m.type === 'query') {
            const r = answer(gen, m.cypher);
            if (r) w.onmessage?.({ data: { ...r, id: m.id } as FromWorker });
          }
        }, 1);
      },
    };
    return w;
  };
  return { spawn, made };
}

describe('wasm watchdog', () => {
  it('terminates an overrunning worker, returns a timeout error and serves the next query from a fresh one', async () => {
    const { spawn, made } = fakeWorkers((gen) => (gen === 0 ? undefined : { type: 'result', id: 0, columns: ['n'], rows: [{ n: gen }] }));
    const engine = await openWasm({ seedUrl: 'file:///seed/', spawn, timeoutMs: 50 });
    const err = await engine.query('MATCH (n) RETURN n').catch((e) => e);
    expect(err).toBeInstanceOf(QueryTimeoutError);
    expect(err.code).toBe('timeout');
    expect(made[0]!.terminated).toBe(true);
    expect(await engine.query('RETURN 1 AS n')).toEqual({ columns: ['n'], rows: [{ n: 1 }] });
    expect(made).toHaveLength(2);
    await engine.close();
  });

  it('gives up on a boot that overruns, and retries a replacement once', async () => {
    // First open never boots: openWasm rejects after the boot timeout.
    const stuck = fakeWorkers(() => undefined, () => false);
    await expect(openWasm({ seedUrl: 'file:///seed/', spawn: stuck.spawn, bootTimeoutMs: 30 })).rejects.toThrow(/did not load the seed/);
    expect(stuck.made[0]!.terminated).toBe(true);
    // Worker 0 boots and hangs on its query; replacement 1 never boots; the retry, 2, serves.
    const { spawn, made } = fakeWorkers(
      (gen) => (gen === 0 ? undefined : { type: 'result', id: 0, columns: ['n'], rows: [{ n: gen }] }),
      (gen) => gen !== 1,
    );
    const engine = await openWasm({ seedUrl: 'file:///seed/', spawn, timeoutMs: 30, bootTimeoutMs: 30 });
    await expect(engine.query('RETURN 1 AS n')).rejects.toBeInstanceOf(QueryTimeoutError);
    expect((await engine.query('RETURN 1 AS n')).rows).toEqual([{ n: 2 }]);
    expect(made.map((m) => m.terminated)).toEqual([true, true, false]);
    await engine.close();
  });

  it('replaces a worker whose WASM instance trapped', async () => {
    let calls = 0;
    const { spawn, made } = fakeWorkers((gen) =>
      gen === 0 && calls++ === 0 ? { type: 'error', id: 0, error: 'unreachable', trap: true } : { type: 'result', id: 0, columns: ['n'], rows: [{ n: gen }] },
    );
    const engine = await openWasm({ seedUrl: 'file:///seed/', spawn, timeoutMs: 1000 });
    await expect(engine.query('RETURN 1 AS n')).rejects.toThrow(/unreachable/);
    expect(made[0]!.terminated).toBe(true);
    expect((await engine.query('RETURN 1 AS n')).rows).toEqual([{ n: 1 }]);
    await engine.close();
  });
});
