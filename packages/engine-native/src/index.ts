import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Database, type PlanNode, type ParamValue } from '@relate/relate';
import { StoreLockedError } from '@ferrata/core';
import type { Engine, QueryResult, Row, StatementPlan } from '@ferrata/core';

export interface OpenNativeOptions {
  readOnly?: boolean;
  /** Per-statement timeout in ms. Default 30000. */
  timeoutMs?: number;
  /** A transaction body running longer than this is rolled back and its transaction() rejects. Default TX_BODY_MS. */
  txBodyMs?: number;
}

/**
 * A transaction body (the callback of transaction()) may run this long; past it the transaction is rolled back,
 * the statements of other sessions waiting for it go ahead, and transaction() rejects. A ledger write takes ms.
 */
export const TX_BODY_MS = 60_000;

type Conn = ReturnType<Database['connect']>;
type Params = Record<string, unknown> | undefined;

function sumDbHits(node: PlanNode): number {
  let n = node.actual?.db_hits ?? 0;
  for (const c of node.children) n += sumDbHits(c);
  return n;
}

/** The procedures a plan calls: each ProcedureCall operator's details start with the resolved name (db.labels()). */
function procedureCalls(node: PlanNode, out: string[] = []): string[] {
  if (node.operator === 'ProcedureCall') out.push(String(node.details ?? '').split('(')[0]!.trim());
  for (const c of node.children) procedureCalls(c, out);
  return out;
}

/** Every operator of a plan, in tree order. */
function operators(node: PlanNode, out: string[] = []): string[] {
  out.push(node.operator);
  for (const c of node.children) operators(c, out);
  return out;
}

const asParams = (p: Params) => p as Record<string, ParamValue> | undefined;

/**
 * Relate's begin/commit/rollback are synchronous and refuse to start while an async query is in flight on
 * the connection ("a synchronous begin cannot start while an async query is in flight"; e.g. a background
 * name-index build racing a ledger write in `ui --record`). So a transaction begins, commits and rolls back
 * only once no query is in flight, and transactions run one after another. A transaction is exclusive:
 * statements from other sessions (`mcp --http --record` serves several on one store) wait while one is asked
 * for or open. Every statement runs on the one connection, and Relate serializes overlapping calls on a
 * connection: a slow statement (a background name-index build, a statement running to its timeout) delays every
 * session's next one. `fn` gets this engine, and its statements (wrapping engines included) run inside the
 * transaction.
 */
function wrap(conn: Conn, readOnly: boolean, close: () => void, txBodyMs: number): Engine {
  let inFlight = 0;
  const drained: (() => void)[] = [];
  /** The transaction queue: each one starts after the previous has finished. */
  let txQueue: Promise<unknown> = Promise.resolve();
  /**
   * The transaction whose callback is running in this async context: its statements run inside it; a nested
   * transaction() fails fast. `open` turns false when it has ended (committed, rolled back or expired), so a
   * late statement of an expired body is refused instead of running outside it.
   */
  const inTx = new AsyncLocalStorage<{ open: boolean }>();
  /** Transactions asked for and not finished; `settled` resolves when that count drops back to 0. */
  let pending = 0;
  let settled: Promise<void> = Promise.resolve();
  let release = () => undefined as void;

  /**
   * A statement from outside every transaction waits while one is asked for or open: on the one connection it
   * would run inside that transaction (seeing its uncommitted writes, and failing it if the statement fails:
   * "transaction failed; rollback required"). A transaction's own statements (its async context) run at once.
   *
   * Deadlock hazard: a transaction body must not await a promise started outside it that runs a statement
   * (a memoized or shared in-flight query, e.g. a memoEngine cache entry created by another session). That
   * statement is gated behind this very transaction, and the body would wait for it forever; the body
   * watchdog (TX_BODY_MS) then rolls the transaction back.
   */
  async function gated<R>(fn: () => Promise<R>): Promise<R> {
    const tx = inTx.getStore();
    if (tx && !tx.open) throw new Error('transaction ended: a statement of its body ran after it was committed, rolled back or expired');
    if (!tx) while (pending > 0) await settled;
    return run(fn);
  }

  async function run<R>(fn: () => Promise<R>): Promise<R> {
    inFlight++;
    try {
      return await fn();
    } finally {
      if (--inFlight === 0) for (const f of drained.splice(0)) f();
    }
  }
  /** Settles when the queries in flight have finished. Callers re-check inFlight and act in the same tick. */
  const drain = () => new Promise<void>((resolve) => drained.push(resolve));

  /** The body's result, or a rejection once it has run longer than txBodyMs (it is then rolled back). */
  function watched<T>(body: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expiry = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`transaction body ran past ${txBodyMs} ms; rolled back (a body must not await a promise that never settles)`)),
        txBodyMs,
      );
    });
    return Promise.race([body, expiry]).finally(() => clearTimeout(timer));
  }

  const engine: Engine = {
    kind: 'native',
    readOnly,
    query: (cypher, params) =>
      gated(async () => {
        const r = await conn.queryAsync(cypher, asParams(params));
        return { columns: r.columns, rows: r.rows as Row[] } as QueryResult;
      }),
    profile: (cypher, params) =>
      gated(async () => {
        const t0 = performance.now();
        const r = await conn.queryAsync(`PROFILE ${cypher}`, asParams(params));
        const ms = performance.now() - t0;
        return { rows: r.rows as Row[], dbHits: r.plan ? sumDbHits(r.plan.root) : 0, ms };
      }),
    explain: (cypher, params) =>
      gated(async (): Promise<StatementPlan> => {
        // Plans the statement and runs nothing; the class and the calls come from Relate's own reading of it.
        const r = await conn.queryAsync(`EXPLAIN ${cypher}`, asParams(params));
        if (!r.plan) throw new Error('EXPLAIN returned no plan');
        return { queryType: r.queryType, procedures: procedureCalls(r.plan.root), namespace: r.namespace, operators: operators(r.plan.root) };
      }),
    transaction<T>(fn: (tx: Engine) => Promise<T>): Promise<T> {
      // Inside a transaction's own callback a second one would wait for the first forever (the queue).
      if (inTx.getStore()) return Promise.reject(new Error('nested transaction: the native engine runs one transaction at a time'));
      // From now on statements from outside wait (gated); the ones already in flight finish first.
      if (pending++ === 0) settled = new Promise<void>((resolve) => (release = resolve));
      const mine = txQueue.then(async () => {
        const token = { open: true };
        try {
          // Each check of inFlight and the synchronous begin/commit/rollback after it run in one tick, so no
          // query can start in between.
          while (inFlight > 0) await drain();
          conn.begin();
          try {
            const out = await watched(inTx.run(token, () => fn(engine)));
            while (inFlight > 0) await drain();
            conn.commit();
            return out;
          } catch (e) {
            token.open = false;
            while (inFlight > 0) await drain();
            try {
              conn.rollback();
            } catch {
              /* keep the original error */
            }
            throw e;
          }
        } finally {
          token.open = false;
          if (--pending === 0) release();
        }
      });
      txQueue = mine.catch(() => undefined);
      return mine;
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
 * so a failed writable open is mapped to StoreLockedError only when the directory looks like a store (manifest.json or .relate.lock).
 */
export function openNative(path: string, opts: OpenNativeOptions = {}): Engine {
  const readOnly = opts.readOnly ?? false;
  let db: Database;
  try {
    db = Database.open(path, { readOnly });
  } catch (e) {
    if (!readOnly && path !== ':memory:' && isGenericInternal(e) && looksLikeStore(path)) {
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
  }, opts.txBodyMs ?? TX_BODY_MS);
}

function isGenericInternal(e: unknown): boolean {
  const err = e as { code?: string | null; message?: string };
  return err?.code === 'Neo.DatabaseError.General.UnknownError' && err?.message === 'internal error';
}

/**
 * The generic open failure is identical for a held store and a junk directory. Tell them apart on the
 * filesystem only (no engine open, which costs ~30 s and ~6.5 GB on the full store): a store has a valid
 * manifest.json, or, when it was just created and never checkpointed, Relate's `.relate.lock` file.
 */
function looksLikeStore(path: string): boolean {
  try {
    const manifest = join(path, 'manifest.json');
    if (existsSync(manifest)) {
      JSON.parse(readFileSync(manifest, 'utf8'));
      return true;
    }
  } catch {
    return false;
  }
  return existsSync(join(path, '.relate.lock'));
}
