// @vitest-environment happy-dom
// The page asks for /meta only where `ferrata ui` can be (it binds 127.0.0.1): on GitHub Pages the probe is skipped,
// so the console shows no 404 and the browser engine boots at once.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isLoopback, probeServer } from '../src/engine';

afterEach(() => vi.unstubAllGlobals());

describe('the /meta probe', () => {
  it('knows the loopback host names', () => {
    for (const h of ['127.0.0.1', '127.1.2.3', 'localhost', 'LOCALHOST', 'app.localhost', '[::1]', '::1']) expect(isLoopback(h), h).toBe(true);
    for (const h of ['rayyer220.github.io', 'example.com', '10.0.0.1', '192.168.1.5', '127.0.0.1.nip.io', '']) expect(isLoopback(h), h).toBe(false);
  });

  it('never fetches /meta off loopback', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    expect(await probeServer('rayyer220.github.io')).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('asks /meta on loopback and takes a ferrata ui answer', async () => {
    const meta = { mode: 'slice', nodes: 3, rels: 2, banner: 'slice · test', record: false };
    const fetch = vi.fn(async () => new Response(JSON.stringify(meta), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetch);
    expect(await probeServer('127.0.0.1')).toMatchObject({ mode: 'slice', nodes: 3 });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String((fetch.mock.calls[0] as unknown[])[0])).toMatch(/\/meta$/);
  });
});
