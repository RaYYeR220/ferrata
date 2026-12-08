// The name index behind `ferrata ui`, for the page's cursor in HTTP mode. The server holds the index over the
// whole store (built once at its start); the page asks POST /names/search instead of pulling ~2M names.
//
// Core's Cursor calls `names.search()` synchronously, so this index answers from a cache that `prefetch()`
// fills before each cursor call that needs names (find, a name/address filter). A miss returns no names and
// fetches in the background: the cursor then falls back to what it does without an index (catalog samples,
// text scans), never to a wrong answer.
import { TOKEN_HEADER } from '@ferrata/engine-http';
import type { NameIndex, NameMatch, NameSearch } from '@ferrata/core';

interface Entry extends NameSearch {
  /** How many ranked candidates the server was asked for. */
  candidates: number;
  /** Every exact namesake, even when the reply carried only the first few thousand. */
  namesakeTotal: number;
}

/** Ask the server for at least this many ranked names, so later calls with other limits hit the cache. */
const MIN_CANDIDATES = 50;
const MAX_CANDIDATES = 200;
const CACHE = 300;

const key = (text: string, label?: string) => `${label ?? ''}\u0000${text.trim()}`;

function pageToken(): string | null {
  return document.querySelector('meta[name="ferrata-token"]')?.getAttribute('content') ?? null;
}

export class RemoteNameIndex {
  private readonly cache = new Map<string, Entry>();

  constructor(private readonly base: string) {}

  /** Fetches (or reuses) the search for `text` in `label`; resolves once `search()` can answer it. */
  async prefetch(text: string, label?: string, candidates = MIN_CANDIDATES): Promise<Entry> {
    const k = key(text, label);
    const hit = this.cache.get(k);
    if (hit && hit.candidates >= candidates) return hit;
    const limit = Math.min(MAX_CANDIDATES, Math.max(MIN_CANDIDATES, candidates));
    const token = pageToken();
    const res = await fetch(`${this.base}names/search`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { [TOKEN_HEADER]: token } : {}) },
      body: JSON.stringify({ text, ...(label ? { label } : {}), limit }),
    });
    const body = (await res.json().catch(() => null)) as { exact?: NameMatch[]; ranked?: NameMatch[]; namesakeTotal?: number; error?: string } | null;
    if (!res.ok || !body || !Array.isArray(body.exact) || !Array.isArray(body.ranked)) {
      throw new Error(`name search failed: ${body?.error ?? res.statusText}`);
    }
    const entry: Entry = { exact: body.exact, ranked: body.ranked, candidates: limit, namesakeTotal: body.namesakeTotal ?? body.exact.length };
    this.cache.delete(k);
    this.cache.set(k, entry);
    while (this.cache.size > CACHE) this.cache.delete(this.cache.keys().next().value!);
    return entry;
  }

  /** NameIndex.search, from the cache. */
  search(text: string, opts: { label?: string; candidates: number }): NameSearch {
    const hit = this.cache.get(key(text, opts.label));
    if (!hit) {
      this.prefetch(text, opts.label, opts.candidates).catch(() => undefined);
      return { exact: [], ranked: [] };
    }
    return { exact: hit.exact, ranked: hit.ranked.slice(0, opts.candidates) };
  }

  /** Exact namesakes on the server, when its reply was capped. */
  namesakeTotal(text: string, label?: string): number | undefined {
    return this.cache.get(key(text, label))?.namesakeTotal;
  }

  /**
   * For CursorOptions.names, which is typed as the in-process NameIndex class. The cursor only calls search()
   * on it (find, goal-ranked samples, name hints), which this class implements with the same signature.
   */
  asNameIndex(): NameIndex {
    return this as unknown as NameIndex;
  }
}
