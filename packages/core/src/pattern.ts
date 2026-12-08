export type Op = '=' | '<>' | 'IN' | 'CONTAINS' | 'STARTS WITH' | '>' | '>=' | '<' | '<=' | 'IS NULL' | 'IS NOT NULL';
export type Scalar = string | number | boolean;
export interface Filter { key: string; op: Op; value?: Scalar | Scalar[] }
/** nodeId = focused single node (compiled to `<v>.node_id = $pN`). */
export interface NodeVar { v: string; label: string; filters: Filter[]; nodeId?: number }
export interface Hop { r: string; type: string; dir: 'out' | 'in'; relFilters: Filter[]; target: NodeVar }
export interface Pattern { anchor: NodeVar; hops: Hop[] }
export interface ReturnItem { v: string; key?: string; agg?: 'count' | 'collect' | 'min' | 'max' | 'sum' | 'avg'; distinct?: boolean; as?: string }
export interface AnswerSpec { return: ReturnItem[]; distinct?: boolean; orderBy?: { item: number; desc?: boolean }[]; limit?: number }

const KNOWN: Record<string, string> = { Entity: 'e', Officer: 'o', Intermediary: 'i', Address: 'a', Other: 'x' };

/** Variable name for a node of `label` at `depth`: Entity at 1 -> 'e1'. */
export function varFor(label: string, depth: number): string {
  return (KNOWN[label] ?? (label.charAt(0).toLowerCase() || 'n')) + depth;
}

/** The node the walk currently stands on. */
export function lastVar(p: Pattern): NodeVar {
  return p.hops.at(-1)?.target ?? p.anchor;
}
