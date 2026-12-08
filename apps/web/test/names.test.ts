import { describe, expect, it } from 'vitest';
import type { Catalog, Engine } from '@ferrata/core';
import { RemoteNameIndex } from '../src/names';
import { WalkSession } from '../src/walk';

const catalog: Catalog = {
  builtAt: '2026-12-08',
  labels: [{ name: 'Intermediary', count: 2 }],
  relTypes: [],
  props: [],
};
/** The find below must fail before it ever reaches the engine. */
const engine: Engine = {
  kind: 'http',
  readOnly: true,
  query: () => Promise.reject(new Error('the engine was queried')),
  close: async () => undefined,
};

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('RemoteNameIndex', () => {
  it('a failed name search fails find(), instead of finding nothing', async () => {
    const remote = new RemoteNameIndex('http://127.0.0.1:1/', { fetch: async () => reply(500, { error: 'index exploded' }) });
    const walk = new WalkSession({ engine, catalog, remote }, '');
    await expect(walk.find('MOSSACK FONSECA & CO.')).rejects.toThrow(/name search failed: index exploded/);
    expect(walk.hits).toBeNull();
  });

  it('an unreachable server fails find() too', async () => {
    const remote = new RemoteNameIndex('http://127.0.0.1:1/', {
      fetch: async () => {
        throw new TypeError('fetch failed');
      },
    });
    await expect(new WalkSession({ engine, catalog, remote }, '').find('X')).rejects.toThrow(/fetch failed/);
  });

  it('shares one request among concurrent prefetches of the same name', async () => {
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const remote = new RemoteNameIndex('http://127.0.0.1:1/', {
      fetch: async () => {
        calls++;
        await gate;
        return reply(200, { exact: [{ nodeId: 1, label: 'Intermediary', name: 'A', score: 1 }], ranked: [], namesakeTotal: 1 });
      },
    });
    const a = remote.prefetch('A', 'Intermediary', 20);
    const b = remote.prefetch('A', 'Intermediary', 20);
    release();
    await Promise.all([a, b]);
    expect(calls).toBe(1);
    expect(remote.search('A', { label: 'Intermediary', candidates: 20 }).exact.map((m) => m.nodeId)).toEqual([1]);
  });

  it('a cache miss answers empty and fetches in the background (the cursor falls back)', async () => {
    let calls = 0;
    const remote = new RemoteNameIndex('http://127.0.0.1:1/', {
      fetch: async () => {
        calls++;
        return reply(200, { exact: [], ranked: [{ nodeId: 2, label: 'Intermediary', name: 'B C', score: 0.5 }], namesakeTotal: 0 });
      },
    });
    expect(remote.search('B', { candidates: 5 })).toEqual({ exact: [], ranked: [] });
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toBe(1);
    expect(remote.search('B', { candidates: 5 }).ranked.map((m) => m.nodeId)).toEqual([2]);
  });
});
