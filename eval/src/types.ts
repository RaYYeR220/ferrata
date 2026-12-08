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
  rowsDigest?: { sorted: string; ordered: string };
  /** Present only for LIMIT-without-ORDER-BY queries: the same Cypher with LIMIT stripped (capped at NO_LIMIT_CAP rows). */
  rowsNoLimit?: unknown[][];
  ms: number;
  fetchedAt: string;
  error?: string;
}

export const NO_LIMIT_CAP = 5000;

/** Gold answers with more rows than this are stored as a count and hashes. */
export const DIGEST_THRESHOLD = 500;
