import { Database, type PlanNode, type ParamValue } from '@relate/relate';
import { StoreLockedError } from '@ferrata/core';
import type { Engine, QueryResult, Row } from '@ferrata/core';

export interface OpenNativeOptions {
  readOnly?: boolean;
  /** Per-statement timeout in ms. Default 30000. */
  timeoutMs?: number;
}

type Conn = ReturnType<Database['connect']>;
type Params = Record<string, unknown> | undefined;

function sumDbHits(node: PlanNode): number {
  let n = node.actual?.db_hits ?? 0;
  for (const c of node.children) n += sumDbHits(c);
  return n;
}

const asParams = (p: Params) => p as Record<string, ParamValue> | undefined;

function wrap(conn: Conn, readOnly: boolean, close: () => void): Engine {
  const engine: Engine = {
    kind: 'native',
    readOnly,
    async query(cypher, params): Promise<QueryResult> {
      const r = await conn.queryAsync(cypher, asParams(params));
      return { columns: r.columns, rows: r.rows as Row[] };
    },
    async profile(cypher, params) {
      const t0 = performance.now();
      const r = await conn.queryAsync(`PROFILE ${cypher}`, asParams(params));
      const ms = performance.now() - t0;
      return { rows: r.rows as Row[], dbHits: r.plan ? sumDbHits(r.plan.root) : 0, ms };
    },
    async transaction<T>(fn: (tx: Engine) => Promise<T>): Promise<T> {
      conn.begin();
      try {
        const out = await fn(engine);
        conn.commit();
        return out;
      } catch (e) {
        try {
          conn.rollback();
        } catch {
          /* keep the original error */
        }
        throw e;
      }
    },
    async close() {
      close();
    },
  };
  return engine;
}

/**
 * Open a Relate store. `':memory:'` or a directory path.
 *
 * Relate 1.5.0 reports a second writable open of a held store only as a generic
 * `internal error` (code Neo.DatabaseError.General.UnknownError, GQLSTATUS 42000),
 * so a failed writable open is mapped to StoreLockedError only when a read-only open of the same path succeeds.
 */
export function openNative(path: string, opts: OpenNativeOptions = {}): Engine {
  const readOnly = opts.readOnly ?? false;
  let db: Database;
  try {
    db = Database.open(path, { readOnly });
  } catch (e) {
    if (!readOnly && path !== ':memory:' && isGenericInternal(e) && isHeldByWriter(path)) {
      throw new StoreLockedError(path, { cause: e });
    }
    throw e;
  }
  const conn = db.connect();
  conn.setStatementTimeout(opts.timeoutMs ?? 30000);
  let closed = false;
  return wrap(conn, readOnly, () => {
    if (closed) return;
    closed = true;
    // The 1.5.0 client has no explicit close; the handle is released when it is collected.
    // Flush a writer so nothing is lost if the process exits right after.
    if (!readOnly) db.checkpoint();
  });
}

function isGenericInternal(e: unknown): boolean {
  const err = e as { code?: string | null; message?: string };
  return err?.code === 'Neo.DatabaseError.General.UnknownError' && err?.message === 'internal error';
}

/**
 * The generic open failure is identical for a held store and a junk directory. A read-only open
 * succeeds while a writer holds a healthy store and fails on a junk one, so use it to tell them apart.
 */
function isHeldByWriter(path: string): boolean {
  try {
    Database.open(path, { readOnly: true });
    return true; // the 1.5.0 client has no close; the probe handle is released when collected
  } catch {
    return false;
  }
}
