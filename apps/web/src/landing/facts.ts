// The numbers the hero draws, read from data.json (written by scripts/landing-data.ts; nothing here is typed in by
// hand). `graph` = the whole graph; `walk` = the hero walk as the workbench runs it on the slice.
import data from './data.json';

export interface Jurisdiction {
  code: string;
  name: string;
  count: number;
  /** e.jurisdiction is not a place here (XXX: no jurisdiction recorded). */
  unknown?: boolean;
  note?: string;
}

export interface Fork {
  code: string;
  count: number;
  cypher: string;
  params: Record<string, unknown>;
  profile: { dbHits: number; ms: number };
}

export const GRAPH = data.graph as typeof data.graph & { jurisdictions: Jurisdiction[] };
export const SLICE = data.slice;
export const WALK = data.walk;

export const JURISDICTIONS: Jurisdiction[] = GRAPH.jurisdictions;
export const QUESTION = WALK.question;
/** The narrowing number, one value per pick: 26,768 → 1 → 4,364 → 1,372 → 612 → 3. */
export const SIZES: number[] = WALK.sizes;
/** MOSSACK FONSECA & CO. (Panama)'s companies by jurisdiction, most first. */
export const MF_JUR: { value: string; count: number }[] = WALK.jurisdictions;
export const STATUSES: { value: string; count: number }[] = WALK.statuses;
export const OFFICERS: { name: string; companies: number }[] = WALK.officers;
export const FORKS: Fork[] = WALK.forks as Fork[];
export const PICKED_JUR = 'BVI';
export const PICKED_STATUS = 'Shelf company';

export const fmt = (n: number): string => n.toLocaleString('en-US');

/** A param as the workbench's panel shows it: strings single-quoted. */
export const showParam = (v: unknown): string => (typeof v === 'string' ? `'${v.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'` : String(v));

/** The jurisdictions MOSSACK FONSECA & CO. (Panama) has companies in, beyond the top ten the hero lists. */
export const MF_OTHER = MF_JUR.slice(10);
