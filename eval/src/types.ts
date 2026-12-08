export interface Question {
  id: string;
  question: string;
  cypher: string;
}

export type GoldStatus = 'ok' | 'error' | 'timeout' | 'empty';

export interface GoldEntry {
  id: string;
  status: GoldStatus;
  columns: string[];
  /** Normalized rows. Empty when the answer is large and only `rowCount` + `rowsDigest` are kept. */
  rows: unknown[][];
  rowCount?: number;
  /**
   * sorted / ordered: sha256 of the row keys (multiset); set / orderedSet: the same over the de-duplicated keys
   * (sorted, and in first-occurrence order), which is what scoring compares (set semantics, ruling R1).
   */
  rowsDigest?: { sorted: string; ordered: string; set?: string; orderedSet?: string };
  /** Distinct rows of a digest-only answer. */
  distinctCount?: number;
  /** Present only for LIMIT-without-ORDER-BY queries: the same Cypher with LIMIT stripped (capped at NO_LIMIT_CAP rows). */
  rowsNoLimit?: unknown[][];
  /** True when the unlimited pool reached NO_LIMIT_CAP (it is an arbitrary prefix), or the unlimited run failed. Such answers are unverifiable. */
  rowsNoLimitTruncated?: boolean;
  /** Why rowsNoLimit is missing, when the unlimited run failed. */
  rowsNoLimitError?: string;
  ms: number;
  fetchedAt: string;
  error?: string;
}

export const NO_LIMIT_CAP = 5000;

/** Gold answers with more rows than this are stored as a count and hashes. */
export const DIGEST_THRESHOLD = 500;
