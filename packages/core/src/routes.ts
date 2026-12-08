import type { Engine } from './engine';
import type { Filter, Pattern } from './pattern';

const filterSig = (f: Filter) => `${f.key} ${f.op}`;

/** Shape of a pattern with every value stripped: labels, rel types, directions, filter keys and ops. */
export function routeSignature(p: Pattern): string {
  const node = (n: Pattern['anchor']) => {
    const fs = n.filters.map(filterSig).sort().join(',');
    return `(${n.label}${n.nodeId !== undefined ? '#' : ''}{${fs}})`;
  };
  const hops = p.hops.map((h) => {
    const rf = h.relFilters.map(filterSig).sort().join(',');
    const rel = `[${h.type}{${rf}}]`;
    return (h.dir === 'out' ? `-${rel}->` : `<-${rel}-`) + node(h.target);
  });
  return node(p.anchor) + hops.join('');
}

export interface RouteHit {
  routeId: string;
  score: number;
  signature: string;
  template: string;
  goal: string;
  uses: number;
  wins: number;
  steps: { op: string; args: unknown }[];
}

const num = (x: unknown) => (typeof x === 'bigint' ? Number(x) : Number(x ?? 0));

function parseSteps(raw: unknown): { op: string; args: unknown }[] {
  try {
    const v = JSON.parse(String(raw ?? '[]'));
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

/** Routes whose goal embedding is nearest to `goalEmbedding`, with at least `minWins` confirmed wins. */
export async function recallRoutes(engine: Engine, goalEmbedding: Float32Array, k = 3, minWins = 1): Promise<RouteHit[]> {
  const limit = Math.max(1, Math.floor(k));
  const r = await engine.query(
    `MATCH (r:Route) SEARCH r IN (VECTOR INDEX route_goal FOR $q WHERE r.wins >= $minWins LIMIT $k) SCORE AS s
     RETURN r.id AS id, s AS score, r.signature AS signature, r.template AS template, r.goal AS goal,
            r.uses AS uses, r.wins AS wins, r.steps AS steps
     ORDER BY s DESC`,
    { q: Array.from(goalEmbedding), k: limit, minWins },
  );
  return r.rows.map((row) => ({
    routeId: String(row.id),
    score: Number(row.score),
    signature: String(row.signature),
    template: String(row.template ?? ''),
    goal: String(row.goal ?? ''),
    uses: num(row.uses),
    wins: num(row.wins),
    steps: parseSteps(row.steps),
  }));
}
