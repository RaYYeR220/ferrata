import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Engine } from '@ferrata/core';
import { openFixture } from '../../../packages/core/test/fixture/open';
import { startUi } from '../src/ui/server';

let engine: Engine;
let ui: Awaited<ReturnType<typeof startUi>>;
let dir: string;
const lines: string[] = [];

beforeAll(async () => {
  engine = await openFixture({ readOnly: true });
  dir = mkdtempSync(join(tmpdir(), 'ferrata-ui-names-'));
  ui = await startUi({ engine, port: 0, webDir: dir, log: (m) => lines.push(m) });
});
afterAll(async () => {
  await ui.close();
  await engine.close();
  rmSync(dir, { recursive: true, force: true });
});

function post(path: string, body: unknown, token?: string) {
  return new Promise<{ status: number; json: any }>((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = request(
      {
        host: '127.0.0.1',
        port: ui.port,
        method: 'POST',
        path,
        headers: { 'content-type': 'application/json', ...(token ? { 'x-ferrata-token': token } : {}) },
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : null }));
      },
    );
    req.on('error', reject);
    req.end(data);
  });
}

describe('ui server /names/search', () => {
  it('needs the token', async () => {
    expect((await post('/names/search', { text: 'MOSSACK FONSECA & CO.' })).status).toBe(401);
    expect((await post('/names/search', { text: 'MOSSACK FONSECA & CO.' }, 'wrong')).status).toBe(401);
  });

  it('answers every exact namesake, then ranked names, in the name index shape', async () => {
    const r = await post('/names/search', { text: 'MOSSACK FONSECA & CO.', limit: 5 }, ui.token);
    expect(r.status).toBe(200);
    expect(r.json.exact.map((m: { nodeId: number }) => m.nodeId).sort()).toEqual([3001, 3002]);
    for (const m of [...r.json.exact, ...r.json.ranked]) {
      expect(Object.keys(m).sort()).toEqual(['label', 'name', 'nodeId', 'score']);
    }
    expect(r.json.exact.every((m: { label: string; name: string }) => m.label === 'Intermediary' && m.name === 'MOSSACK FONSECA & CO.')).toBe(true);
    expect(r.json.namesakeTotal).toBe(2);
    expect(r.json.ranked.length).toBeLessThanOrEqual(5);
  });

  it('narrows by label and ranks partial names', async () => {
    const r = await post('/names/search', { text: "o'brien", label: 'Officer' }, ui.token);
    expect(r.status).toBe(200);
    expect(r.json.exact).toEqual([]);
    expect(r.json.ranked[0]).toMatchObject({ nodeId: 2001, label: 'Officer', name: "O'BRIEN HOLDINGS" });
    const none = await post('/names/search', { text: 'MOSSACK FONSECA & CO.', label: 'Officer' }, ui.token);
    expect(none.json.exact).toEqual([]);
  });

  it('refuses bad requests', async () => {
    expect((await post('/names/search', {}, ui.token)).status).toBe(400);
    expect((await post('/names/search', { text: '  ' }, ui.token)).status).toBe(400);
    expect((await post('/names/search', { text: 'x', limit: 0 }, ui.token)).status).toBe(400);
    expect((await post('/names/search', { text: 'x', label: 7 }, ui.token)).status).toBe(400);
    expect((await post('/names/search', { text: 'x'.repeat(501) }, ui.token)).status).toBe(400);
  });

  it('builds the index once at start and says so in one line', async () => {
    await post('/names/search', { text: 'JOHN SMITH' }, ui.token);
    expect(lines.filter((l) => /name index/.test(l))).toHaveLength(1);
  });
});
