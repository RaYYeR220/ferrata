export type Row = Record<string, unknown>;

export interface QueryResult {
  columns: string[];
  rows: Row[];
}

export interface Engine {
  readonly kind: 'native' | 'wasm' | 'http';
  readonly readOnly: boolean;
  query(cypher: string, params?: Record<string, unknown>): Promise<QueryResult>;
  profile?(cypher: string, params?: Record<string, unknown>): Promise<{ rows: Row[]; dbHits: number; ms: number }>;
  /** Native only. */
  transaction?<T>(fn: (tx: Engine) => Promise<T>): Promise<T>;
  /** The statement's plan, without running it (EXPLAIN). Native only: the UI server checks /query statements with it. */
  explain?(cypher: string, params?: Record<string, unknown>): Promise<StatementPlan>;
  close(): Promise<void>;
}

/** What Relate's planner says of a statement before it runs. */
export interface StatementPlan {
  /** Relate's plan-time class: 'r' read, 'w' write, 'rw' read and write (LOAD CSV, CALL subqueries), 's' schema. */
  queryType: string;
  /**
   * The procedures the plan calls, by the name Relate resolved (db.labels), in plan order. Calls inside COUNT {},
   * COLLECT {} and EXISTS {} are not in the plan tree: the text guard checks those.
   */
  procedures: string[];
  /** The graph the statement runs on: 'neo4j' (the store), or 'system' after USE system. */
  namespace: string;
  /** Every operator of the plan; SHOW and TERMINATE statements plan as one Catalog operator. */
  operators: string[];
}

const text = (e: unknown): string => {
  const x = e as { code?: unknown; message?: unknown } | null;
  return `${typeof x?.code === 'string' ? x.code : ''} ${typeof x?.message === 'string' ? x.message : String(e)}`;
};

/**
 * A statement timed out: the engine's statement timeout (Relate: TransactionTimedOutClientConfiguration) or a
 * client's (the HTTP engine's request timeout, the WASM watchdog), in which case the server may still be running it.
 */
export function isTimeoutError(e: unknown): boolean {
  return /TransactionTimedOut|timed out/i.test(text(e));
}

/**
 * The statement built one value over Relate's expression memory limit (256 MB by default): a result set,
 * a collect() or a DISTINCT over too many rows. Code TransactionOutOfMemoryError.
 */
export function isValueLimitError(e: unknown): boolean {
  return /TransactionOutOfMemory|tried to build a single value/i.test(text(e));
}

export const STORE_LOCKED_HINT =
  'store is held by another writer; rerun with --read-only or stop the other process';

export class StoreLockedError extends Error {
  readonly hint: string;
  constructor(path: string, options?: { cause?: unknown }) {
    super(`cannot open ${path}: ${STORE_LOCKED_HINT}`, options);
    this.name = 'StoreLockedError';
    this.hint = STORE_LOCKED_HINT;
  }
}
