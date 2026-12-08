import { afterEach, describe, expect, it } from 'vitest';
import { HttpEngineError, openHttp, TOKEN_HEADER } from '../src/index';

type Call = { url: string; init: RequestInit };

/** A fetch that answers every request with `answer`, recording what was sent. */
function fakeFetch(answer: (c: Call) => Promise<Response> | Response) {
  const calls: Call[] = [];
  const f = (async (url: string, init: RequestInit) => {
    const c = { url, init };
    calls.push(c);
    return answer(c);
  }) as unknown as typeof fetch;
  return { f, calls };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

afterEach(() => {
  delete (globalThis as { document?: unknown }).document;
});

describe('http engine', () => {
  it('posts the statement with its token and returns columns and rows', async () => {
    const { f, calls } = fakeFetch(() => json({ columns: ['n'], rows: [{ n: 1 }] }));
    const e = openHttp('http://127.0.0.1:4747/', { fetch: f, token: 't0k' });
    expect(await e.query('RETURN $x AS n', { x: 1 })).toEqual({ columns: ['n'], rows: [{ n: 1 }] });
    expect(calls[0]!.url).toBe('http://127.0.0.1:4747/query');
    expect((calls[0]!.init.headers as Record<string, string>)[TOKEN_HEADER]).toBe('t0k');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ cypher: 'RETURN $x AS n', params: { x: 1 } });
  });

  it('takes the token from the page the server served', async () => {
    (globalThis as { document?: unknown }).document = {
      querySelector: (sel: string) => (sel === 'meta[name="ferrata-token"]' ? { getAttribute: () => 'from-page' } : null),
    };
    const { f, calls } = fakeFetch(() => json({ columns: [], rows: [] }));
    await openHttp('http://127.0.0.1:1', { fetch: f }).query('RETURN 1');
    expect((calls[0]!.init.headers as Record<string, string>)[TOKEN_HEADER]).toBe('from-page');
  });

  it('sends BigInt params as numbers, or strings past 2^53', async () => {
    const { f, calls } = fakeFetch(() => json({ columns: [], rows: [] }));
    await openHttp('http://x', { fetch: f }).query('RETURN 1', { a: 12n, b: 2n ** 60n });
    expect(JSON.parse(String(calls[0]!.init.body)).params).toEqual({ a: 12, b: '1152921504606846976' });
  });

  it('reports a server error with its status', async () => {
    const { f } = fakeFetch(() => json({ error: 'write statements are refused: this engine is read-only' }, 403));
    const err = await openHttp('http://x', { fetch: f }).query('CREATE (n)').catch((e) => e);
    expect(err).toBeInstanceOf(HttpEngineError);
    expect(err).toMatchObject({ status: 403, code: 'http', message: expect.stringMatching(/read-only/) });
  });

  it('reports a 200 that is not JSON, or has no rows, as a bad response', async () => {
    const html = fakeFetch(() => new Response('<!doctype html><p>proxy page</p>', { status: 200 }));
    expect(await openHttp('http://x', { fetch: html.f }).query('RETURN 1').catch((e) => e)).toMatchObject({ code: 'bad_response', status: 200 });
    const empty = fakeFetch(() => json({ columns: ['n'] }));
    expect(await openHttp('http://x', { fetch: empty.f }).query('RETURN 1').catch((e) => e)).toMatchObject({ code: 'bad_response' });
  });

  it('maps a timeout to the timeout code and an unreachable server to network', async () => {
    const slow = fakeFetch(
      (c) =>
        new Promise<Response>((_, reject) => {
          c.init.signal!.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
        }),
    );
    const t = await openHttp('http://x', { fetch: slow.f, timeoutMs: 20 }).query('RETURN 1').catch((e) => e);
    expect(t).toBeInstanceOf(HttpEngineError);
    expect(t).toMatchObject({ code: 'timeout', status: 0 });
    const down = fakeFetch(() => Promise.reject(new TypeError('fetch failed')));
    const n = await openHttp('http://x', { fetch: down.f }).query('RETURN 1').catch((e) => e);
    expect(n).toMatchObject({ code: 'network', message: expect.stringMatching(/cannot reach http:\/\/x\/query: fetch failed/) });
  });
});
