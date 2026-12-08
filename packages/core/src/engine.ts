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
  close(): Promise<void>;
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
